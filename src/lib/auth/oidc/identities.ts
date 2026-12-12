import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { oidcIdentities, oidcRefreshTokens, oidcSessions, sessions } from "@/db/schema";
import { hashSessionToken } from "@/lib/auth/session";
import { getServerSecret } from "@/lib/security/server-secret";
import { base64UrlDecode } from "./utils";
import { rc2h, rc2log } from "./rc2-debug";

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

/**
 * Remembers that the web session behind `sessionToken` came from a provider sign-in, with the provider's session id
 * (`sid` claim) when the ID token carried one, so a back-channel logout can end exactly that session.
 */
export async function recordOidcSession(env: CloudflareEnv, userId: string, sessionToken: string, sid: unknown): Promise<void> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.tokenHash, await hashSessionToken(sessionToken))).limit(1);
	rc2log("recordOidcSession", { sessionFound: Boolean(session), session: rc2h(session?.id), sid: rc2h(sid), sidType: typeof sid });
	if (!session) return;
	const value = typeof sid === "string" && sid.length > 0 && sid.length <= 191 ? sid : null;
	await db.insert(oidcSessions).values({ sessionId: session.id, userId, sid: value }).onConflictDoUpdate({ target: oidcSessions.sessionId, set: { sid: value } });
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
	const [session] = await db.select({ id: sessions.id, deferred: oidcSessions.logoutDeferredAt, oidcRow: oidcSessions.sessionId, oidcSid: oidcSessions.sid }).from(sessions).leftJoin(oidcSessions, eq(oidcSessions.sessionId, sessions.id)).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	rc2log("markStepUpPending.enter", { sessionFound: Boolean(session), session: rc2h(session?.id), hasOidcRow: Boolean(session?.oidcRow), storedSid: rc2h(session?.oidcSid), deferred: Boolean(session?.deferred) });
	if (!session) return true;
	// A logout already held back for this session is applied, never cleared or pushed out by a new step-up: otherwise a
	// session the provider ended could stay alive by starting step-up after step-up.
	if (session.deferred) {
		await db.delete(sessions).where(eq(sessions.id, session.id));
		return false;
	}
	await db.update(oidcSessions).set({ stepUpUntil: new Date(now.getTime() + STEP_UP_LOGOUT_WINDOW_MS) }).where(eq(oidcSessions.sessionId, session.id));
	const [after] = await db.select({ stepUpUntil: oidcSessions.stepUpUntil }).from(oidcSessions).where(eq(oidcSessions.sessionId, session.id)).limit(1);
	rc2log("markStepUpPending.done", { session: rc2h(session.id), rowAfter: Boolean(after), stepUpUntil: after?.stepUpUntil?.toISOString() ?? null });
	return true;
}

/**
 * The step-up succeeded: the session now belongs to the provider session the step-up created (`sid` of the new ID
 * token, or none when it carried none, so a late logout for the old `sid` cannot match it), and the hold is over.
 */
export async function finishStepUpSession(env: CloudflareEnv, sessionHash: string, sid: unknown): Promise<void> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id }).from(sessions).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	rc2log("finishStepUpSession", { sessionFound: Boolean(session), session: rc2h(session?.id), newSid: rc2h(sid) });
	if (!session) return;
	const value = typeof sid === "string" && sid.length > 0 && sid.length <= 191 ? sid : null;
	await db.update(oidcSessions).set({ sid: value, stepUpUntil: null, logoutDeferredAt: null }).where(eq(oidcSessions.sessionId, session.id));
}

/**
 * The step-up failed or was abandoned. A logout that was held back during it now applies (the session is deleted);
 * otherwise the hold simply ends. Returns whether the session was deleted.
 */
export async function abandonStepUpSession(env: CloudflareEnv, sessionHash: string): Promise<boolean> {
	const db = getDb(env);
	const [session] = await db.select({ id: sessions.id, deferred: oidcSessions.logoutDeferredAt }).from(sessions).innerJoin(oidcSessions, eq(oidcSessions.sessionId, sessions.id)).where(eq(sessions.tokenHash, sessionHash)).limit(1);
	rc2log("abandonStepUpSession", { sessionFound: Boolean(session), session: rc2h(session?.id), deferred: Boolean(session?.deferred) });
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
