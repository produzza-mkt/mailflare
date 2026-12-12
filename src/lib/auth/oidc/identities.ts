import { and, eq, gt, lt } from "drizzle-orm";
import { getDb } from "@/db";
import { oidcIdentities, oidcPendingLogins, oidcRefreshTokens, oidcRetiredSids, oidcSessions, sessions } from "@/db/schema";
import { newId } from "@/lib/ids";
import { hashSessionToken, SESSION_COOKIE } from "@/lib/auth/session";
import { getServerSecret } from "@/lib/security/server-secret";
import { LOGOUT_TOKEN_MAX_AGE_SECONDS } from "./logout-token";
import { base64UrlDecode } from "./utils";

/**
 * Fork: the binding between an account and its provider identity (issuer + `sub`), and what the offboarding access
 * check keeps per account (docs/sso-oidc.md, "Offboarding").
 *
 * - The first provider sign-in of an account records `(iss, sub)`. From then on the account is found by that pair,
 *   whatever email the provider asserts, and a sign-in whose verified email names the account but whose `sub` differs
 *   is refused. One account has one identity; one identity names one account (unique index).
 * - The refresh token is stored encrypted (AES-GCM, key derived from the installation's signing secret, which is per
 *   tenant in tenancy mode), with the account id as associated data so a ciphertext cannot be moved to another row.
 */

export type OidcIdentity = typeof oidcIdentities.$inferSelect;
export type IdentityState = "active" | "suspect" | "suspended" | "unmonitored";

function primary(env: CloudflareEnv) {
	return getDb({ DB: env.DB_PRIMARY ?? env.DB } as CloudflareEnv);
}

export async function findIdentityBySubject(env: CloudflareEnv, issuer: string, subject: string): Promise<OidcIdentity | null> {
	const [row] = await primary(env).select().from(oidcIdentities).where(and(eq(oidcIdentities.issuer, issuer), eq(oidcIdentities.subject, subject))).limit(1);
	return row ?? null;
}

export async function getIdentity(env: CloudflareEnv, userId: string): Promise<OidcIdentity | null> {
	const [row] = await primary(env).select().from(oidcIdentities).where(eq(oidcIdentities.userId, userId)).limit(1);
	return row ?? null;
}

/** Whether `identity` is exactly this provider identity. */
export function sameIdentity(identity: Pick<OidcIdentity, "issuer" | "subject">, issuer: string, subject: string): boolean {
	return identity.issuer === issuer && identity.subject === subject;
}

/**
 * Records the account's provider identity. False when it could not be recorded because the account or the identity is
 * already bound elsewhere (a concurrent first sign-in, or another account holding this `sub`).
 */
export async function bindIdentity(env: CloudflareEnv, userId: string, issuer: string, subject: string, now = new Date()): Promise<boolean> {
	if (!issuer || !subject || issuer.length > 191 || subject.length > 191) return false;
	try {
		await getDb(env).insert(oidcIdentities).values({ userId, issuer, subject, state: "active", boundAt: now, lastSignInAt: now, lastOkAt: now });
		return true;
	} catch {
		const current = await getIdentity(env, userId);
		return !!current && sameIdentity(current, issuer, subject);
	}
}

/**
 * Pre-binding by the operator before the person ever signs in through the provider (rc2 P6, import API; the same
 * record the primary admin's `bind` leaves): `unmonitored`, no sign-in time, since there is no refresh token yet.
 * True only when this call inserted the row; false when the account or the identity is already bound (the caller
 * re-reads to tell a repeat of the same binding from a conflict). An existing row is never touched.
 */
export async function preBindIdentity(env: CloudflareEnv, userId: string, issuer: string, subject: string, now = new Date()): Promise<boolean> {
	if (!issuer || !subject || issuer.length > 191 || subject.length > 191) return false;
	try {
		await getDb(env).insert(oidcIdentities).values({ userId, issuer, subject, state: "unmonitored", boundAt: now, lastSignInAt: null, lastOkAt: null });
		return true;
	} catch {
		return false;
	}
}

// ---- Refresh token storage ------------------------------------------------------------------------

const encoder = new TextEncoder();
const toBase64Url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function tokenKey(env: CloudflareEnv): Promise<CryptoKey> {
	const material = await crypto.subtle.importKey("raw", encoder.encode(await getServerSecret(env)), "HKDF", false, ["deriveKey"]);
	return crypto.subtle.deriveKey(
		{ name: "HKDF", hash: "SHA-256", salt: encoder.encode("mailflare-oidc"), info: encoder.encode("refresh-token-v1") },
		material,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
}

export async function encryptRefreshToken(env: CloudflareEnv, userId: string, token: string): Promise<string> {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(userId) }, await tokenKey(env), encoder.encode(token)));
	return `v1.${toBase64Url(iv)}.${toBase64Url(sealed)}`;
}

/** The plain token, or null when the value cannot be opened (another installation's key, a tampered row). */
export async function decryptRefreshToken(env: CloudflareEnv, userId: string, value: string): Promise<string | null> {
	const [version, iv, sealed] = value.split(".");
	if (version !== "v1" || !iv || !sealed) return null;
	try {
		const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: base64UrlDecode(iv) as BufferSource, additionalData: encoder.encode(userId) }, await tokenKey(env), base64UrlDecode(sealed) as BufferSource);
		return new TextDecoder().decode(plain);
	} catch {
		return null;
	}
}

export type StoredRefreshToken = { token: string; version: number; expiresAt: Date | null };

export async function readRefreshToken(env: CloudflareEnv, userId: string): Promise<StoredRefreshToken | null> {
	const [row] = await primary(env).select().from(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, userId)).limit(1);
	if (!row) return null;
	const token = await decryptRefreshToken(env, userId, row.token);
	return token ? { token, version: row.version, expiresAt: row.expiresAt ?? null } : null;
}

/** Stores a token obtained at a sign-in: it replaces whatever was there, whatever its version. */
export async function saveRefreshToken(env: CloudflareEnv, userId: string, token: string, expiresIn: number | null, now = new Date()): Promise<void> {
	const db = getDb(env);
	const value = await encryptRefreshToken(env, userId, token);
	const expiresAt = expiresIn ? new Date(now.getTime() + expiresIn * 1000) : null;
	const [current] = await db.select({ version: oidcRefreshTokens.version }).from(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, userId)).limit(1);
	if (current) {
		await db.update(oidcRefreshTokens).set({ token: value, version: current.version + 1, obtainedAt: now, expiresAt }).where(eq(oidcRefreshTokens.userId, userId));
		return;
	}
	try {
		await db.insert(oidcRefreshTokens).values({ userId, token: value, version: 1, obtainedAt: now, expiresAt });
	} catch {
		// A concurrent sign-in stored one first: overwrite it, ours is as fresh.
		await db.update(oidcRefreshTokens).set({ token: value, obtainedAt: now, expiresAt }).where(eq(oidcRefreshTokens.userId, userId));
	}
}

/**
 * Stores a rotated token only if the stored one is still the version that was used (compare and swap), so a check that
 * finishes after a newer sign-in never puts back an older token. False when the row moved on.
 */
export async function rotateRefreshToken(env: CloudflareEnv, userId: string, expectedVersion: number, token: string, expiresIn: number | null, now = new Date()): Promise<boolean> {
	const value = await encryptRefreshToken(env, userId, token);
	const expiresAt = expiresIn ? new Date(now.getTime() + expiresIn * 1000) : undefined;
	const updated = await getDb(env)
		.update(oidcRefreshTokens)
		.set({ token: value, version: expectedVersion + 1, obtainedAt: now, ...(expiresAt ? { expiresAt } : {}) })
		.where(and(eq(oidcRefreshTokens.userId, userId), eq(oidcRefreshTokens.version, expectedVersion)))
		.returning({ userId: oidcRefreshTokens.userId });
	return updated.length > 0;
}

export async function deleteRefreshToken(env: CloudflareEnv, userId: string): Promise<void> {
	await getDb(env).delete(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, userId));
}

// ---- Provider sessions --------------------------------------------------------------------------

const sidValue = (sid: unknown): string | null => (typeof sid === "string" && sid.length > 0 && sid.length <= 191 ? sid : null);

/**
 * Remembers that the web session behind `sessionToken` came from a provider sign-in, with the provider's session id
 * (`sid` claim) when the ID token carried one, so a back-channel logout can end exactly that session. False when
 * there is no such web session: the caller fails closed, since a provider session a logout cannot reach must not live.
 */
export async function recordOidcSession(env: CloudflareEnv, userId: string, sessionToken: string, sid: unknown): Promise<boolean> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.tokenHash, await hashSessionToken(sessionToken))).limit(1);
	if (!session) return false;
	const value = sidValue(sid);
	await db.insert(oidcSessions).values({ sessionId: session.id, userId, sid: value }).onConflictDoUpdate({ target: oidcSessions.sessionId, set: { sid: value } });
	return true;
}

/**
 * Records the web session of a provider sign-in (`recordOidcSession`), or, when that cannot be done, deletes it and
 * returns false: the caller refuses the sign-in (rc2 M3, fail closed).
 */
export async function recordOidcSessionOrDiscard(env: CloudflareEnv, userId: string, sessionToken: string | null, sid: unknown): Promise<boolean> {
	const recorded = !!sessionToken && (await recordOidcSession(env, userId, sessionToken, sid).catch((error) => {
		console.error("OIDC session record failed", error instanceof Error ? error.name : "error");
		return false;
	}));
	if (recorded) return true;
	console.error("OIDC sign-in refused: its web session could not be recorded as a provider session");
	if (sessionToken) await getDb(env).delete(sessions).where(eq(sessions.tokenHash, await hashSessionToken(sessionToken))).catch(() => undefined);
	return false;
}

/** The session token a `completeLogin` response sets as its cookie. */
export function sessionTokenFromLogin(response: Response): string | null {
	const cookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
	const value = cookies.find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))?.slice(SESSION_COOKIE.length + 1).split(";")[0];
	return value ? decodeURIComponent(value) : null;
}

// ---- Provider sign-in waiting to be finished (rc2 M3, L3) --------------------------------------------------

/** Longer than a login challenge lives (5 minutes), so the row outlasts the challenge it belongs to. */
const PENDING_LOGIN_MS = 10 * 60_000;

export type PendingSsoLogin = typeof oidcPendingLogins.$inferSelect;

/** What a provider sign-in proved, kept until the sign-in is complete. */
export type ProviderSignIn = { issuer: string; subject: string; sid: unknown; refreshToken: string | null; refreshExpiresIn: number | null };

/**
 * Fork: a provider sign-in that is not finished yet, keyed by the hash of a one-time token: the login challenge of
 * the account's own second step (`/api/auth/mfa/verify`, `/api/auth/passkey/mfa/verify`), or the link token of the
 * local password confirmation (`/api/auth/oidc/link`, rc2 L3). The identity (`iss`+`sub`), the `sid` and the refresh
 * token (encrypted like `oidc_refresh_tokens`) wait here: nothing is bound, stored or reinstated before the sign-in
 * is complete (docs/sso-oidc.md, "Binding").
 */
export async function rememberPendingSsoLogin(env: CloudflareEnv, token: string, userId: string, signIn: ProviderSignIn, now = new Date()): Promise<void> {
	const db = getDb(env);
	await db.delete(oidcPendingLogins).where(lt(oidcPendingLogins.expiresAt, now));
	await db.insert(oidcPendingLogins).values({
		challengeHash: await hashSessionToken(token),
		userId,
		sid: sidValue(signIn.sid),
		issuer: signIn.issuer,
		subject: signIn.subject,
		refreshToken: signIn.refreshToken ? await encryptRefreshToken(env, userId, signIn.refreshToken) : null,
		refreshExpiresAt: signIn.refreshToken && signIn.refreshExpiresIn ? new Date(now.getTime() + signIn.refreshExpiresIn * 1000) : null,
		expiresAt: new Date(now.getTime() + PENDING_LOGIN_MS),
	});
}

/** The unexpired pending sign-in under `token`, left in place. */
export async function peekPendingSsoLogin(env: CloudflareEnv, token: string, now = new Date()): Promise<PendingSsoLogin | null> {
	const [row] = await primary(env).select().from(oidcPendingLogins).where(and(eq(oidcPendingLogins.challengeHash, await hashSessionToken(token)), gt(oidcPendingLogins.expiresAt, now))).limit(1);
	return row ?? null;
}

/** Removes and returns the unexpired pending sign-in under `token` (single use). */
export async function takePendingSsoLogin(env: CloudflareEnv, token: string, now = new Date()): Promise<PendingSsoLogin | null> {
	const [row] = await getDb(env).delete(oidcPendingLogins).where(and(eq(oidcPendingLogins.challengeHash, await hashSessionToken(token)), gt(oidcPendingLogins.expiresAt, now))).returning();
	return row ?? null;
}

/** Keeps a pending sign-in taken with `takePendingSsoLogin` under another token (the confirmation's second step). */
export async function movePendingSsoLogin(env: CloudflareEnv, row: PendingSsoLogin, token: string, now = new Date()): Promise<void> {
	await getDb(env).insert(oidcPendingLogins).values({ ...row, challengeHash: await hashSessionToken(token), expiresAt: new Date(now.getTime() + PENDING_LOGIN_MS) });
}

/** The provider sign-in a pending row holds; null when it has no identity (a row written before rc2 L3). */
export async function pendingSignIn(env: CloudflareEnv, row: PendingSsoLogin, now = new Date()): Promise<ProviderSignIn | null> {
	if (!row.issuer || !row.subject) return null;
	const refreshToken = row.refreshToken ? await decryptRefreshToken(env, row.userId, row.refreshToken) : null;
	const left = row.refreshExpiresAt ? Math.floor((row.refreshExpiresAt.getTime() - now.getTime()) / 1000) : null;
	return { issuer: row.issuer, subject: row.subject, sid: row.sid, refreshToken, refreshExpiresIn: left && left > 0 ? left : null };
}

/** How long a step-up at the provider holds back the logout of the session that started it. */
export const STEP_UP_LOGOUT_WINDOW_MS = 10 * 60_000;

/**
 * Fork: a step-up re-authenticates at the provider (`prompt=login`), and the provider then ends its previous session
 * and sends a back-channel logout for the old `sid`. That must not end the web session doing the step-up: mark it,
 * for a short window, so `applyBackchannelLogout` holds such a logout back (docs/sso-oidc.md, "Step-up and
 * back-channel logout"). A session without an `oidc_sessions` row is not a provider session: nothing to do.
 */
export async function markStepUpPending(env: CloudflareEnv, sessionHash: string, now = new Date()): Promise<boolean> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id, provider: oidcSessions.sessionId, deferred: oidcSessions.logoutDeferredAt }).from(sessions).leftJoin(oidcSessions, eq(oidcSessions.sessionId, sessions.id)).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	if (!session || !session.provider) return true;
	// A logout already held back for this session is applied, never cleared or pushed out by a new step-up: otherwise a
	// session the provider ended could stay alive by starting step-up after step-up.
	if (session.deferred) {
		await db.delete(sessions).where(eq(sessions.id, session.id));
		return false;
	}
	// Fail closed: a provider session that could not be marked would lose its session to the step-up's own logout.
	const marked = await db.update(oidcSessions).set({ stepUpUntil: new Date(now.getTime() + STEP_UP_LOGOUT_WINDOW_MS) }).where(eq(oidcSessions.sessionId, session.id)).returning({ sessionId: oidcSessions.sessionId });
	return marked.length > 0;
}

/**
 * How long a `sid` retired by a step-up is remembered: as long as a logout token for it can be accepted
 * (`LOGOUT_TOKEN_MAX_AGE_SECONDS` after it was issued, which is about when the step-up finished), plus slack for
 * clock skew and the provider's asynchronous delivery.
 */
export const RETIRED_SID_MS = (LOGOUT_TOKEN_MAX_AGE_SECONDS + 5 * 60) * 1000;

/**
 * The step-up succeeded: the session now belongs to the provider session the step-up created (`sid` of the new ID
 * token, or none when it carried none), and the hold is over. The old `sid` is remembered as retired by this session
 * (`oidc_retired_sids`), because the provider's logout for it can arrive after this point: for the same account, with
 * no session still bound to it, that logout is a no-op (`applyBackchannelLogout`). It is recorded before the session
 * moves, so a logout arriving in between still finds the session held back.
 */
export async function finishStepUpSession(env: CloudflareEnv, sessionHash: string, sid: unknown, now = new Date()): Promise<void> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id, userId: oidcSessions.userId, sid: oidcSessions.sid }).from(sessions).innerJoin(oidcSessions, eq(oidcSessions.sessionId, sessions.id)).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	if (!session) return;
	const value = sidValue(sid);
	if (session.sid && session.sid !== value) {
		await db.delete(oidcRetiredSids).where(lt(oidcRetiredSids.expiresAt, now));
		await db.insert(oidcRetiredSids).values({ id: newId("ors"), sid: session.sid, sessionId: session.id, userId: session.userId, expiresAt: new Date(now.getTime() + RETIRED_SID_MS) });
	}
	await db.update(oidcSessions).set({ sid: value, stepUpUntil: null, logoutDeferredAt: null }).where(eq(oidcSessions.sessionId, session.id));
}

/**
 * The step-up failed or was abandoned. A logout that was held back during it now applies (the session is deleted);
 * otherwise the hold simply ends. Returns whether the session was deleted.
 */
export async function abandonStepUpSession(env: CloudflareEnv, sessionHash: string): Promise<boolean> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id, deferred: oidcSessions.logoutDeferredAt }).from(sessions).innerJoin(oidcSessions, eq(oidcSessions.sessionId, sessions.id)).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	if (!session) return false;
	if (session.deferred) {
		await db.delete(sessions).where(eq(sessions.id, session.id));
		return true;
	}
	await db.update(oidcSessions).set({ stepUpUntil: null }).where(eq(oidcSessions.sessionId, session.id));
	return false;
}

/**
 * After a provider sign-in or step-up that proved the identity: the provider vouches for the account right now, so a
 * pending refusal is cleared and the check starts again from a fresh token (when the provider sent one).
 */
export async function recordProviderSignIn(env: CloudflareEnv, userId: string, tokens: { refreshToken: string | null; refreshExpiresIn: number | null }, now = new Date()): Promise<void> {
	if (tokens.refreshToken) await saveRefreshToken(env, userId, tokens.refreshToken, tokens.refreshExpiresIn, now);
	const [identity] = await getDb(env).select({ state: oidcIdentities.state }).from(oidcIdentities).where(eq(oidcIdentities.userId, userId)).limit(1);
	if (!identity) return;
	const hasToken = !!tokens.refreshToken || !!(await getDb(env).select({ userId: oidcRefreshTokens.userId }).from(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, userId)).limit(1))[0];
	await getDb(env).update(oidcIdentities).set({
		lastSignInAt: now,
		lastOkAt: now,
		// A suspended account changes state only through reinstatement (see offboarding.ts).
		...(identity.state === "suspended" ? {} : { state: hasToken ? "active" : "unmonitored" }),
		suspectSince: null,
		suspectCount: 0,
		suspectAmbiguous: false,
		indeterminateAt: null,
		checkDueAt: null,
		lastError: null,
	}).where(eq(oidcIdentities.userId, userId));
}
