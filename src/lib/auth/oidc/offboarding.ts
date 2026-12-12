import { and, asc, eq, gt, gte, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { auditLogs, oidcIdentities, oidcLogoutJtis, oidcPendingLogins, oidcRefreshTokens, oidcRetiredSids, oidcSessions, sessions, users } from "@/db/schema";
import { hasPasswordHash } from "@/lib/auth/password";
import { getAccountSeatError } from "@/lib/licenses/seats";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { getUserMailRevision } from "@/lib/realtime/revision";
import { isOidcEnabled, readOffboardingSettings, readOidcConfig } from "./config";
import { deleteRefreshToken, findIdentityBySubject, readRefreshToken, rotateRefreshToken, type OidcIdentity } from "./identities";
import { getProviderMetadata, refreshGrant } from "./provider";
import type { OidcConfig, OidcProviderMetadata } from "./types";

/**
 * Fork: offboarding through the OpenID Connect provider (docs/sso-oidc.md, "Offboarding").
 *
 * Every account bound to a provider identity that has a refresh token is checked every `OIDC_ACCESS_CHECK_MINUTES`
 * by a refresh grant. Only HTTP 400 `invalid_grant` counts as a refusal, and a refusal suspends the account only when:
 * - it persists: a second refusal at least `OIDC_REVOCATION_GRACE_MINUTES` after the first (24 hours when the
 *   attempt before it got no answer, since that attempt may have consumed our own token), or a second refusal at the
 *   next run when a valid back-channel logout token named the account within the last 15 minutes (two independent
 *   signals agree; rc2 M1: the logout skips the grace, never the second check);
 * - the token is not one that can have lapsed on its own (expired per the provider, or unused for seven days);
 * - it is not one of many: when more accounts are refused within an hour than `OIDC_OFFBOARDING_MAX_PER_HOUR`, or
 *   more than half of the monitored accounts, the provider is the likelier cause (restored, re-created, keys or
 *   subject mode changed) and nobody is suspended until that clears;
 * - the provider is known to be sane (rc2 M1): another monitored account was confirmed after this one's first refusal,
 *   or, failing that, a sample of the others checked on the spot confirms one (with no other monitored account, the
 *   rules above are enough).
 * Network errors, timeouts, 5xx, 429, redirects, unexpected bodies, discovery failures and client errors
 * (`invalid_client` and the like) never count.
 *
 * Suspension sets `users.disabled` (which already refuses web sessions, app passwords on every protocol, API and MCP
 * keys, and ends open IMAP and submission sessions within their 60-second revalidation), deletes the web sessions,
 * and records why. Mail keeps arriving and nothing is deleted except the dead refresh token. It is undone by an admin
 * (re-enabling the account), or by the person's next provider sign-in unless `OIDC_OFFBOARDING_AUTO_REINSTATE=0`.
 *
 * States of `oidc_identities.state`:
 * - `active`: monitored, last answer fine.
 * - `suspect`: refused at least once, waiting for confirmation.
 * - `suspended`: suspended by this feature (or found refused while already disabled).
 * - `unmonitored`: bound, but no usable refresh token (provider sent none, token lapsed, admin reinstated): not
 *   checked until the next provider sign-in.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
/** A token unused this long may have expired on its own (Authentik's default validity is 30 days). */
export const STALE_TOKEN_MS = 7 * 24 * HOUR_MS;
/** Grace after a refusal that followed an unanswered attempt (which may have rotated our token away). */
export const AMBIGUOUS_GRACE_MS = 24 * HOUR_MS;
/** A logout token this recent corroborates a refusal. */
export const CORROBORATION_MS = 15 * MINUTE_MS;
/** Retry delay after an attempt without a usable answer. */
const RETRY_UNKNOWN_MS = 5 * MINUTE_MS;
/** Accounts checked per run (the scheduler runs every minute on Node). */
const BATCH = 50;
/** Consecutive attempts without an answer that end the run: the provider is down, wait for the next one. */
const MAX_UNKNOWN_STREAK = 3;
const LEASE_MS = 2 * MINUTE_MS;

export type AccessCheckReport = { checked: number; ok: number; refused: number; unknown: number; suspended: number; held: number; lapsed: number; stopped?: string };

type Settings = OidcConfig["offboarding"];
type UserRow = typeof users.$inferSelect;

const db = (env: CloudflareEnv) => getDb(env);

/** The scheduled job: a bounded batch of due accounts. Does nothing (no query) unless OIDC and offboarding are on. */
export async function runOidcAccessChecks(env: CloudflareEnv, now = new Date()): Promise<AccessCheckReport | null> {
	if (!isOidcEnabled(env) || !readOffboardingSettings(env).enabled) return null;
	const config = readOidcConfig(env);
	if (!config) return null;
	const report: AccessCheckReport = { checked: 0, ok: 0, refused: 0, unknown: 0, suspended: 0, held: 0, lapsed: 0 };
	await reconcileAdminReinstatements(env, now);
	await db(env).delete(oidcLogoutJtis).where(lt(oidcLogoutJtis.expiresAt, now));
	await db(env).delete(oidcRetiredSids).where(lt(oidcRetiredSids.expiresAt, now));
	await db(env).delete(oidcPendingLogins).where(lt(oidcPendingLogins.expiresAt, now));
	await reportUncoveredAccounts(env, now);
	let metadata: OidcProviderMetadata;
	try {
		metadata = await getProviderMetadata(config);
	} catch (error) {
		console.warn(`OIDC access check skipped: ${error instanceof Error ? error.message : "discovery failed"}`);
		return { ...report, stopped: "discovery" };
	}
	const settings = config.offboarding;
	const due = await dueIdentities(env, settings, now);
	let unknownStreak = 0;
	const confirmed: { identity: OidcIdentity; user: UserRow; corroborated: boolean }[] = [];
	for (const { identity, user } of due) {
		if (!(await takeLease(env, identity.userId, now))) continue;
		report.checked += 1;
		const result = await checkOne(env, config, metadata, identity, now);
		if (result === "ok") {
			report.ok += 1;
			unknownStreak = 0;
		} else if (result === "unknown") {
			report.unknown += 1;
			unknownStreak += 1;
		} else if (result === "misconfigured") {
			report.unknown += 1;
			return { ...report, stopped: "misconfigured" };
		} else if (result === "lapsed") {
			report.lapsed += 1;
			unknownStreak = 0;
		} else {
			report.refused += 1;
			unknownStreak = 0;
			if (result.confirmed) confirmed.push({ identity: result.identity, user, corroborated: result.corroborated });
		}
		if (unknownStreak >= MAX_UNKNOWN_STREAK) {
			report.stopped = "provider_unavailable";
			break;
		}
	}
	for (const candidate of confirmed) {
		if (await suspensionsHeld(env, settings, now)) {
			report.held += 1;
			continue;
		}
		// rc2 M1: the hold counts only refusals already seen, and checks are staggered, so the first account checked after
		// the provider lost every token could be suspended before the others were asked. Ask a sample of them first.
		if ((await providerEvidence(env, settings, candidate.identity)) === "none") {
			// A run already stopped for a provider without answers does not ask anyone else.
			if (!report.stopped) await checkSample(env, config, metadata, settings, candidate.identity, now);
			if (await suspensionsHeld(env, settings, now)) {
				report.held += 1;
				continue;
			}
			if ((await providerEvidence(env, settings, candidate.identity)) === "none") {
				console.warn("OIDC offboarding is holding a suspension: no other account was confirmed by the provider since this account's first refusal. It is checked again at the next run.");
				report.held += 1;
				continue;
			}
		}
		await suspendAccount(env, candidate.identity, candidate.user, candidate.corroborated ? "provider_refused_after_logout" : "provider_refused", now);
		report.suspended += 1;
	}
	return report;
}

/** The accounts the access check monitors (with `users` joined): the primary admin only when `OIDC_OFFBOARDING_PRIMARY_ADMIN`. */
function monitored(settings: Settings) {
	return and(
		inArray(oidcIdentities.state, ["active", "suspect"]),
		eq(users.disabled, false),
		isNull(users.deletedAt),
		settings.includePrimaryAdmin ? undefined : eq(users.isPrimaryAdmin, false),
	);
}

/** Monitored accounts whose check is due, oldest first; the primary admin only when `OIDC_OFFBOARDING_PRIMARY_ADMIN`. */
async function dueIdentities(env: CloudflareEnv, settings: Settings, now: Date): Promise<{ identity: OidcIdentity; user: UserRow }[]> {
	const staleBefore = new Date(now.getTime() - settings.checkIntervalMinutes * MINUTE_MS);
	const rows = await db(env)
		.select({ identity: oidcIdentities, user: users })
		.from(oidcIdentities)
		.innerJoin(users, eq(users.id, oidcIdentities.userId))
		.where(and(
			monitored(settings),
			or(isNull(oidcIdentities.leaseUntil), lt(oidcIdentities.leaseUntil, now)),
			or(lte(oidcIdentities.checkDueAt, now), and(isNull(oidcIdentities.checkDueAt), or(isNull(oidcIdentities.lastCheckedAt), lte(oidcIdentities.lastCheckedAt, staleBefore)))),
		))
		.orderBy(asc(sql`coalesce(${oidcIdentities.checkDueAt}, ${oidcIdentities.lastCheckedAt}, 0)`))
		.limit(BATCH);
	return rows;
}

async function takeLease(env: CloudflareEnv, userId: string, now: Date): Promise<boolean> {
	const taken = await db(env)
		.update(oidcIdentities)
		.set({ leaseUntil: new Date(now.getTime() + LEASE_MS) })
		.where(and(eq(oidcIdentities.userId, userId), or(isNull(oidcIdentities.leaseUntil), lt(oidcIdentities.leaseUntil, now))))
		.returning({ userId: oidcIdentities.userId });
	return taken.length > 0;
}

type CheckResult = "ok" | "unknown" | "misconfigured" | "lapsed" | { identity: OidcIdentity; confirmed: boolean; corroborated: boolean };

/** One refresh grant for one account, and what it means for that account's state. Releases the lease. */
async function checkOne(env: CloudflareEnv, config: OidcConfig, metadata: OidcProviderMetadata, identity: OidcIdentity, now: Date): Promise<CheckResult> {
	const update = (values: Partial<typeof oidcIdentities.$inferInsert>) => db(env).update(oidcIdentities).set({ leaseUntil: null, lastCheckedAt: now, ...values }).where(eq(oidcIdentities.userId, identity.userId));
	const stored = await readRefreshToken(env, identity.userId);
	if (!stored) {
		await update({ state: "unmonitored", lastError: "no refresh token", checkDueAt: null });
		return "lapsed";
	}
	const outcome = await refreshGrant(config, metadata, stored.token);
	if (outcome.kind === "ok") {
		if (outcome.refreshToken && outcome.refreshToken !== stored.token) {
			try {
				await rotateRefreshToken(env, identity.userId, stored.version, outcome.refreshToken, outcome.refreshExpiresIn, now);
			} catch (error) {
				// The provider rotated, we could not keep the new token: the next refusal may be our own doing.
				console.error("OIDC access check could not store the rotated refresh token", error instanceof Error ? error.name : "error");
				await update({ indeterminateAt: now, lastError: "rotated token not stored", checkDueAt: null });
				return "unknown";
			}
		}
		await update({ state: "active", lastOkAt: now, suspectSince: null, suspectCount: 0, suspectAmbiguous: false, indeterminateAt: null, checkDueAt: null, lastError: null });
		return "ok";
	}
	if (outcome.kind === "unknown") {
		await update({ indeterminateAt: now, lastError: outcome.reason.slice(0, 200), checkDueAt: new Date(now.getTime() + RETRY_UNKNOWN_MS) });
		return "unknown";
	}
	if (outcome.kind === "misconfigured") {
		console.error(`OIDC access check stopped: ${outcome.reason}. Check OIDC_CLIENT_ID, OIDC_CLIENT_SECRET and the provider's grant types. Nobody is suspended for this.`);
		await update({ lastError: outcome.reason.slice(0, 200), checkDueAt: new Date(now.getTime() + RETRY_UNKNOWN_MS) });
		return "misconfigured";
	}
	// invalid_grant. First rule out a token that may simply have lapsed.
	const expired = !!stored.expiresAt && stored.expiresAt.getTime() <= now.getTime();
	const lastOk = identity.lastOkAt?.getTime() ?? identity.boundAt.getTime();
	if (expired || now.getTime() - lastOk > STALE_TOKEN_MS) {
		await deleteRefreshToken(env, identity.userId);
		await update({ state: "unmonitored", lastError: expired ? "refresh token expired" : "refresh token unused too long", checkDueAt: null, suspectSince: null, suspectCount: 0, suspectAmbiguous: false, indeterminateAt: null });
		await createAuditLog(env, { targetUserId: identity.userId, action: "auth.oidc_monitoring_lapsed", metadata: { reason: expired ? "refresh_token_expired" : "refresh_token_stale" } });
		return "lapsed";
	}
	const corroborated = !!identity.logoutAt && now.getTime() - identity.logoutAt.getTime() <= CORROBORATION_MS;
	const first = identity.state !== "suspect" || !identity.suspectSince;
	const suspectSince = first ? now : identity.suspectSince!;
	const ambiguous = (first ? false : identity.suspectAmbiguous) || !!identity.indeterminateAt;
	const count = first ? 1 : identity.suspectCount + 1;
	const graceMs = Math.max(config.offboarding.graceMinutes * MINUTE_MS, ambiguous ? AMBIGUOUS_GRACE_MS : 0);
	// rc2 M1: always a second refusal. A recent logout token only skips the grace, it no longer stands for the second check.
	const confirmed = count >= 2 && (corroborated || now.getTime() - suspectSince.getTime() >= graceMs);
	// Recheck when the grace ends, or at the next run when a logout token corroborates (at least a minute later, so even a
	// zero grace asks twice).
	const recheckAt = new Date(Math.max(corroborated ? 0 : suspectSince.getTime() + graceMs, now.getTime() + MINUTE_MS));
	const values = { state: "suspect", suspectSince, suspectCount: count, suspectAmbiguous: ambiguous, indeterminateAt: null, lastError: "provider refused the refresh token (invalid_grant)", checkDueAt: recheckAt } as const;
	await update(values);
	if (first) console.warn(`OIDC access check: the provider refused an account's refresh token; ${confirmed ? "confirmed" : "waiting for confirmation"}`);
	return { identity: { ...identity, ...values, leaseUntil: null, lastCheckedAt: now }, confirmed, corroborated };
}

/**
 * The mass-refusal hold: more accounts refused (waiting or suspended) within the last hour than the limit, or more
 * than half of the monitored ones, means the provider rather than the people changed. Logged every run and recorded
 * in the audit log once an hour while it lasts.
 */
async function suspensionsHeld(env: CloudflareEnv, settings: Settings, now: Date): Promise<boolean> {
	const hourAgo = new Date(now.getTime() - HOUR_MS);
	const [counts] = await db(env)
		.select({
			waiting: sql<number>`sum(case when ${oidcIdentities.state} = 'suspect' then 1 else 0 end)`,
			recent: sql<number>`sum(case when ${oidcIdentities.state} = 'suspended' and ${oidcIdentities.suspendedAt} >= ${Math.floor(hourAgo.getTime() / 1000)} then 1 else 0 end)`,
			monitored: sql<number>`sum(case when ${oidcIdentities.state} in ('active', 'suspect') then 1 else 0 end)`,
		})
		.from(oidcIdentities);
	const refused = Number(counts?.waiting ?? 0) + Number(counts?.recent ?? 0);
	const monitored = Number(counts?.monitored ?? 0) + Number(counts?.recent ?? 0);
	const held = refused > settings.maxPerHour || (monitored >= 2 && refused * 2 > monitored);
	if (!held) return false;
	console.error(`OIDC offboarding is holding suspensions: ${refused} accounts refused by the provider within an hour (limit ${settings.maxPerHour}, ${monitored} monitored). Check the provider; nobody is suspended until this clears.`);
	const [recentNotice] = await db(env).select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.action, "auth.oidc_suspension_held"), gte(auditLogs.createdAt, hourAgo))).limit(1);
	if (!recentNotice) await createAuditLog(env, { action: "auth.oidc_suspension_held", metadata: { refused, monitored, limit: settings.maxPerHour } });
	return true;
}

/** Most other accounts asked on the spot when a suspension has no evidence the provider is sane (rc2 M1). */
const EVIDENCE_SAMPLE = 5;

/**
 * Whether the provider is known to be sane for a candidate's suspension (rc2 M1):
 * - `single`: no other monitored account, so there is nothing to compare with (the rule before rc2 holds);
 * - `confirmed`: another monitored account was confirmed by the provider after the candidate's first refusal;
 * - `none`: neither. Answers in the same run share one `now`, so "after" is strict: an answer at the same instant as
 *   the first refusal may predate the provider's loss.
 */
async function providerEvidence(env: CloudflareEnv, settings: Settings, candidate: OidcIdentity): Promise<"single" | "confirmed" | "none"> {
	const since = candidate.suspectSince ?? new Date(0);
	const [counts] = await db(env)
		.select({
			others: sql<number>`count(*)`,
			confirmed: sql<number>`sum(case when ${oidcIdentities.lastOkAt} > ${Math.floor(since.getTime() / 1000)} then 1 else 0 end)`,
		})
		.from(oidcIdentities)
		.innerJoin(users, eq(users.id, oidcIdentities.userId))
		.where(and(monitored(settings), ne(oidcIdentities.userId, candidate.userId)));
	if (Number(counts?.others ?? 0) === 0) return "single";
	return Number(counts?.confirmed ?? 0) > 0 ? "confirmed" : "none";
}

/**
 * Checks now up to `EVIDENCE_SAMPLE` other monitored accounts not checked since the candidate's first refusal, oldest
 * check first, so the hold and the evidence can be judged again. Stops at the first attempt without an answer. A refusal found here only marks that account
 * `suspect` (or counts towards its own confirmation at its next check): nobody is suspended from the sample.
 */
async function checkSample(env: CloudflareEnv, config: OidcConfig, metadata: OidcProviderMetadata, settings: Settings, candidate: OidcIdentity, now: Date): Promise<void> {
	const since = candidate.suspectSince ?? now;
	const rows = await db(env)
		.select({ identity: oidcIdentities })
		.from(oidcIdentities)
		.innerJoin(users, eq(users.id, oidcIdentities.userId))
		.where(and(
			monitored(settings),
			ne(oidcIdentities.userId, candidate.userId),
			or(isNull(oidcIdentities.lastCheckedAt), lte(oidcIdentities.lastCheckedAt, since)),
			or(isNull(oidcIdentities.leaseUntil), lt(oidcIdentities.leaseUntil, now)),
		))
		.orderBy(asc(sql`coalesce(${oidcIdentities.lastCheckedAt}, 0)`))
		.limit(EVIDENCE_SAMPLE);
	for (const { identity } of rows) {
		if (!(await takeLease(env, identity.userId, now))) continue;
		const result = await checkOne(env, config, metadata, identity, now);
		// No answer (or a misconfigured client): the provider is not vouching for anything, stop asking.
		if (result === "misconfigured" || result === "unknown") return;
	}
}

/**
 * Suspends one account: disabled (unless it already was, or it is the primary admin), web sessions deleted, the dead
 * refresh token dropped, open realtime sockets told to go. Mail, keys, passkeys and settings stay.
 */
export async function suspendAccount(env: CloudflareEnv, identity: OidcIdentity, user: UserRow, reason: string, now = new Date()): Promise<void> {
	const flipped = await db(env)
		.update(users)
		.set({ disabled: true })
		.where(and(eq(users.id, user.id), eq(users.disabled, false), isNull(users.deletedAt), readOffboardingSettings(env).includePrimaryAdmin ? undefined : eq(users.isPrimaryAdmin, false)))
		.returning({ id: users.id });
	await db(env).delete(sessions).where(eq(sessions.userId, user.id));
	await deleteRefreshToken(env, user.id);
	await db(env).update(oidcIdentities).set({
		state: "suspended",
		suspendedAt: now,
		suspendedReason: reason,
		disabledByOffboarding: flipped.length > 0,
		checkDueAt: null,
		leaseUntil: null,
	}).where(eq(oidcIdentities.userId, user.id));
	await createAuditLog(env, {
		targetUserId: user.id,
		action: "auth.oidc_suspended",
		metadata: { reason, issuer: identity.issuer, firstRefusalAt: identity.suspectSince?.toISOString() ?? now.toISOString(), alreadyDisabled: flipped.length === 0 },
	});
	console.warn(`OIDC offboarding suspended account ${user.id} (${reason})`);
	await closeRealtime(env, user.id);
}

/** Realtime sockets whose session is gone close on the hub's next delivery; send one now. */
async function closeRealtime(env: CloudflareEnv, userId: string): Promise<void> {
	if (!env.REALTIME) return;
	try {
		const revision = await getUserMailRevision(env, userId);
		await env.REALTIME.getByName(userId).fetch("https://mailflare-realtime/notify", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ type: "revision", revision, changed: true }),
		});
	} catch {
		// Best effort: the sockets also close at their next ping.
	}
}

/** Whether a provider sign-in of this identity may lift its suspension (the seat check comes at reinstatement). */
export function mayReinstateAfterSignIn(config: Pick<OidcConfig, "offboarding">, identity: Pick<OidcIdentity, "state" | "disabledByOffboarding">): boolean {
	return config.offboarding.autoReinstate && identity.state === "suspended" && !!identity.disabledByOffboarding;
}

/**
 * A suspension this feature made, lifted by a new provider sign-in of the same identity (the provider vouches for the
 * person again). False when the setting is off, the suspension was not ours, or no license seat is free. Called only
 * once the sign-in is complete, second factor included (rc2 B3).
 */
export async function reinstateAfterSignIn(env: CloudflareEnv, config: Pick<OidcConfig, "offboarding">, identity: OidcIdentity, now = new Date()): Promise<boolean> {
	if (!mayReinstateAfterSignIn(config, identity)) return false;
	if (await getAccountSeatError(env)) {
		console.warn(`OIDC offboarding could not reinstate account ${identity.userId}: no license seat is free`);
		return false;
	}
	const enabled = await db(env).update(users).set({ disabled: false }).where(and(eq(users.id, identity.userId), eq(users.disabled, true), isNull(users.deletedAt))).returning({ id: users.id });
	if (enabled.length === 0) return false;
	await db(env).update(oidcIdentities).set({ state: "active", suspendedAt: null, suspendedReason: null, disabledByOffboarding: false, suspectSince: null, suspectCount: 0, suspectAmbiguous: false, indeterminateAt: null, logoutAt: null, lastOkAt: now }).where(eq(oidcIdentities.userId, identity.userId));
	await createAuditLog(env, { targetUserId: identity.userId, action: "auth.oidc_reinstated", metadata: { by: "provider_sign_in", suspendedAt: identity.suspendedAt?.toISOString() ?? null } });
	return true;
}

/**
 * An admin re-enabled an account this feature had suspended: the suspension is over, and its refresh token is dead, so
 * the account is unmonitored until the person signs in through the provider again.
 */
async function reconcileAdminReinstatements(env: CloudflareEnv, now: Date): Promise<void> {
	const rows = await db(env)
		.select({ userId: oidcIdentities.userId, suspendedAt: oidcIdentities.suspendedAt })
		.from(oidcIdentities)
		.innerJoin(users, eq(users.id, oidcIdentities.userId))
		.where(and(eq(oidcIdentities.state, "suspended"), eq(users.disabled, false)));
	for (const row of rows) {
		await deleteRefreshToken(env, row.userId);
		await db(env).update(oidcIdentities).set({ state: "unmonitored", suspendedAt: null, suspendedReason: null, disabledByOffboarding: false, suspectSince: null, suspectCount: 0, suspectAmbiguous: false, lastCheckedAt: now }).where(and(eq(oidcIdentities.userId, row.userId), eq(oidcIdentities.state, "suspended")));
		await createAuditLog(env, { targetUserId: row.userId, action: "auth.oidc_reinstated", metadata: { by: "admin", suspendedAt: row.suspendedAt?.toISOString() ?? null } });
	}
}

type ProviderSessionRow = { sessionId: string; userId: string; stepUpUntil: Date | null };
const providerSessionColumns = { sessionId: oidcSessions.sessionId, userId: oidcSessions.userId, stepUpUntil: oidcSessions.stepUpUntil };

/**
 * A validated back-channel logout token (docs/sso-oidc.md, "Signing out" and "Step-up and back-channel logout").
 *
 * - With a `sid`, the token names one provider session, never the whole account:
 *   1. the web sessions bound to that `sid` (of the account named by `sub`, when the token has one) end, except one
 *      with a step-up pending, whose logout is held back (`logout_deferred_at`): the step-up callback re-binds it to the
 *      new `sid`, and a failed or abandoned step-up applies the held logout (`applyDeferredLogouts`);
 *   2. only when no web session is bound to it: a `sid` a step-up of the same account retired (`oidc_retired_sids`)
 *      is the provider ending the session that step-up replaced, which can arrive after the callback. Nothing ends,
 *      and neither `logout_at` nor `check_due_at` move, so it cannot corroborate a refusal; only audited;
 *   3. otherwise the `sid` is unknown here: for a bound account, its provider web sessions recorded without a `sid`
 *      (an ID token without one) are the ones it can name, and they end (held back while in step-up, as above). When
 *      there is none, nothing ends: the logout is audited, and `logout_at` and `check_due_at` stay (rc2 F1), so an
 *      unknown `sid` cannot corroborate a refusal.
 * - Without a `sid`, every provider-made web session of the account bound to `sub` ends at once.
 *
 * Whenever something was logged out (not only held back, not a retired `sid`), the account's access check moves to
 * the next run when offboarding is on: a logout alone never suspends anyone (Authentik also sends one for an ordinary
 * sign-out or an expired session), but a refusal right after it is corroborated.
 */
export async function applyBackchannelLogout(env: CloudflareEnv, claims: { iss: string; sub?: string; sid?: string }, now = new Date()): Promise<void> {
	const bound = claims.sub ? await findIdentityBySubject(env, claims.iss, claims.sub) : null;
	// A `sub` that names no account here: with both claims, both must name the same account, so nothing matches.
	if (claims.sub && !bound) return;
	if (!claims.sid) {
		if (!bound) return;
		const rows = await db(env).select(providerSessionColumns).from(oidcSessions).where(eq(oidcSessions.userId, bound.userId));
		await endProviderSessions(env, rows, [bound.userId], now);
		return;
	}
	const found = await db(env).select(providerSessionColumns).from(oidcSessions).where(and(eq(oidcSessions.sid, claims.sid), bound ? eq(oidcSessions.userId, bound.userId) : undefined));
	if (found.length > 0) {
		const { held, rest } = await holdPendingStepUps(env, found, now);
		if (rest.length > 0) await endProviderSessions(env, rest, new Set(rest.map((row) => row.userId)), now);
		return;
	}
	const [retired] = await db(env)
		.select({ userId: oidcRetiredSids.userId })
		.from(oidcRetiredSids)
		.where(and(eq(oidcRetiredSids.sid, claims.sid), gt(oidcRetiredSids.expiresAt, now), bound ? eq(oidcRetiredSids.userId, bound.userId) : undefined))
		.limit(1);
	if (retired) {
		await createAuditLog(env, { targetUserId: retired.userId, action: "auth.oidc_backchannel_logout_retired_sid", metadata: { sessions: 0 } });
		return;
	}
	if (!bound) return;
	const unnamed = await db(env).select(providerSessionColumns).from(oidcSessions).where(and(eq(oidcSessions.userId, bound.userId), isNull(oidcSessions.sid)));
	const { held, rest } = await holdPendingStepUps(env, unnamed, now);
	if (rest.length > 0) await endProviderSessions(env, rest, [bound.userId], now);
	else if (held === 0) await createAuditLog(env, { targetUserId: bound.userId, action: "auth.oidc_backchannel_logout", metadata: { sessions: 0 } });
}

/** Holds back the logout of the sessions with a step-up pending (audited per session); returns the others. */
async function holdPendingStepUps(env: CloudflareEnv, rows: ProviderSessionRow[], now: Date): Promise<{ held: number; rest: ProviderSessionRow[] }> {
	const pending = rows.filter((row) => row.stepUpUntil && row.stepUpUntil.getTime() > now.getTime());
	for (const row of pending) {
		await db(env).update(oidcSessions).set({ logoutDeferredAt: now }).where(eq(oidcSessions.sessionId, row.sessionId));
		await createAuditLog(env, { targetUserId: row.userId, action: "auth.oidc_backchannel_logout_deferred", metadata: { sessions: 1, until: row.stepUpUntil?.toISOString() ?? null } });
	}
	const held = new Set(pending.map((row) => row.sessionId));
	return { held: pending.length, rest: rows.filter((row) => !held.has(row.sessionId)) };
}

/** Deletes `rows` and does the logout bookkeeping (`logout_at`, next access check, audit, realtime) for `userIds`. */
async function endProviderSessions(env: CloudflareEnv, rows: { sessionId: string; userId: string }[], userIds: Iterable<string>, now: Date): Promise<void> {
	for (let index = 0; index < rows.length; index += 90) {
		await db(env).delete(sessions).where(inArray(sessions.id, rows.slice(index, index + 90).map((row) => row.sessionId)));
	}
	const checking = readOffboardingSettings(env).enabled;
	for (const userId of userIds) {
		await db(env).update(oidcIdentities).set({ logoutAt: now, ...(checking ? { checkDueAt: now } : {}) }).where(and(eq(oidcIdentities.userId, userId), ne(oidcIdentities.state, "suspended")));
		await createAuditLog(env, { targetUserId: userId, action: "auth.oidc_backchannel_logout", metadata: { sessions: rows.filter((row) => row.userId === userId).length } });
		await closeRealtime(env, userId);
	}
}

/**
 * Fork: logouts held back during a step-up whose window has passed without the step-up finishing (the person left the
 * provider page): the logout applies now, with the audit and the next access check of the normal path. Cheap when
 * nothing is held (one indexed-free query on a small table).
 */
export async function applyDeferredLogouts(env: CloudflareEnv, now = new Date()): Promise<number> {
	const due = await db(env)
		.select({ sessionId: oidcSessions.sessionId, userId: oidcSessions.userId })
		.from(oidcSessions)
		.where(and(isNotNull(oidcSessions.logoutDeferredAt), lt(oidcSessions.stepUpUntil, now)));
	if (due.length === 0) return 0;
	const checking = readOffboardingSettings(env).enabled;
	for (let index = 0; index < due.length; index += 90) {
		await db(env).delete(sessions).where(inArray(sessions.id, due.slice(index, index + 90).map((row) => row.sessionId)));
	}
	for (const userId of new Set(due.map((row) => row.userId))) {
		await db(env).update(oidcIdentities).set({ logoutAt: now, ...(checking ? { checkDueAt: now } : {}) }).where(and(eq(oidcIdentities.userId, userId), ne(oidcIdentities.state, "suspended")));
		await createAuditLog(env, { targetUserId: userId, action: "auth.oidc_backchannel_logout", metadata: { sessions: due.filter((row) => row.userId === userId).length, deferred: true } });
		await closeRealtime(env, userId);
	}
	return due.length;
}

/** For the admin listing: every bound account with its check state. */
export async function listOidcIdentities(env: CloudflareEnv) {
	return db(env)
		.select({
			userId: oidcIdentities.userId,
			email: users.email,
			disabled: users.disabled,
			isPrimaryAdmin: users.isPrimaryAdmin,
			issuer: oidcIdentities.issuer,
			state: oidcIdentities.state,
			boundAt: oidcIdentities.boundAt,
			lastSignInAt: oidcIdentities.lastSignInAt,
			lastCheckedAt: oidcIdentities.lastCheckedAt,
			lastOkAt: oidcIdentities.lastOkAt,
			suspectSince: oidcIdentities.suspectSince,
			suspendedAt: oidcIdentities.suspendedAt,
			suspendedReason: oidcIdentities.suspendedReason,
			lastError: oidcIdentities.lastError,
			hasRefreshToken: sql<number>`case when ${oidcRefreshTokens.userId} is null then 0 else 1 end`,
		})
		.from(oidcIdentities)
		.innerJoin(users, eq(users.id, oidcIdentities.userId))
		.leftJoin(oidcRefreshTokens, eq(oidcRefreshTokens.userId, oidcIdentities.userId))
		.orderBy(asc(users.email));
}

export type UncoveredReason = "unbound" | "unmonitored" | "no_refresh_token" | "primary_admin_exempt" | "offboarding_disabled";
/**
 * `linked`: the account has a provider identity (whatever its state). `hasPassword`: it can sign in with a password,
 * so a first provider sign-in can bind it by confirming that password; without one it needs a pre-binding by the
 * primary admin (rc2 R1). Never the hash itself.
 */
export type UncoveredAccount = { userId: string; email: string; isPrimaryAdmin: boolean; reason: UncoveredReason; linked: boolean; hasPassword: boolean };

/**
 * Fork (rc2 A2): the active accounts offboarding does not reach, by address. A deactivation at the provider changes
 * nothing for them (their password, app passwords and keys keep working), so the operator has to act by hand:
 * - `primary_admin_exempt`: the primary admin, unless `OIDC_OFFBOARDING_PRIMARY_ADMIN=1`;
 * - `unbound`: never signed in through the provider (password only);
 * - `unmonitored`: bound, but not checked (no usable refresh token, lapsed, reinstated by an admin);
 * - `no_refresh_token`: bound and `active` or `suspect`, but the refresh token is gone;
 * - `offboarding_disabled`: offboarding is off (rc2 F1), so it covers nobody: every active account, bound or not.
 * Disabled and deleted accounts are not listed. No deadline applies to them (owner's decision 2 in the rc2 plan).
 */
export async function listUncoveredAccounts(env: CloudflareEnv): Promise<UncoveredAccount[]> {
	const settings = readOffboardingSettings(env);
	const rows = await db(env)
		.select({
			userId: users.id,
			email: users.email,
			isPrimaryAdmin: users.isPrimaryAdmin,
			passwordHash: users.passwordHash,
			state: oidcIdentities.state,
			hasRefreshToken: sql<number>`case when ${oidcRefreshTokens.userId} is null then 0 else 1 end`,
		})
		.from(users)
		.leftJoin(oidcIdentities, eq(oidcIdentities.userId, users.id))
		.leftJoin(oidcRefreshTokens, eq(oidcRefreshTokens.userId, users.id))
		.where(and(eq(users.disabled, false), isNull(users.deletedAt)))
		.orderBy(asc(users.email));
	const uncovered: UncoveredAccount[] = [];
	for (const row of rows) {
		const isPrimaryAdmin = !!row.isPrimaryAdmin;
		let reason: UncoveredReason | null = null;
		if (!settings.enabled) reason = "offboarding_disabled";
		else if (isPrimaryAdmin && !settings.includePrimaryAdmin) reason = "primary_admin_exempt";
		else if (!row.state) reason = "unbound";
		else if (row.state !== "active" && row.state !== "suspect") reason = "unmonitored";
		else if (!Number(row.hasRefreshToken)) reason = "no_refresh_token";
		if (reason) uncovered.push({ userId: row.userId, email: row.email, isPrimaryAdmin, reason, linked: !!row.state, hasPassword: hasPasswordHash(row.passwordHash) });
	}
	return uncovered;
}

/**
 * One log line a day with how many active accounts offboarding does not cover (rc2 A2), recorded in the audit log as
 * `auth.oidc_uncovered_accounts`, which is also what spaces the lines out (no state kept in the process). Nothing
 * when every account is covered. Runs before discovery, so a provider outage does not silence it. With offboarding off
 * the access check run does nothing, so the scheduler calls `reportOidcCoverage` instead.
 */
async function reportUncoveredAccounts(env: CloudflareEnv, now: Date): Promise<void> {
	const dayAgo = new Date(now.getTime() - 24 * HOUR_MS);
	const [recent] = await db(env).select({ id: auditLogs.id }).from(auditLogs).where(and(eq(auditLogs.action, "auth.oidc_uncovered_accounts"), gte(auditLogs.createdAt, dayAgo))).limit(1);
	if (recent) return;
	const uncovered = await listUncoveredAccounts(env);
	if (uncovered.length === 0) return;
	if (uncovered.every((row) => row.reason === "offboarding_disabled")) {
		console.warn(`OIDC offboarding is off: none of the ${uncovered.length} active accounts is covered. A deactivation at the provider does not reach them (their password, app passwords and keys keep working); see GET /api/admin/oidc/accounts and OIDC_OFFBOARDING.`);
		await createAuditLog(env, { action: "auth.oidc_uncovered_accounts", metadata: { count: uncovered.length, offboardingDisabled: uncovered.length } });
		return;
	}
	const count = (reason: UncoveredReason) => uncovered.filter((row) => row.reason === reason).length;
	const metadata = { count: uncovered.length, unbound: count("unbound"), unmonitored: count("unmonitored"), noRefreshToken: count("no_refresh_token"), primaryAdminExempt: count("primary_admin_exempt") };
	console.warn(`OIDC offboarding: ${metadata.count} active accounts are not covered by offboarding (${metadata.unbound} never bound, ${metadata.unmonitored} unmonitored, ${metadata.noRefreshToken} without a refresh token, ${metadata.primaryAdminExempt} exempt primary admin). A deactivation at the provider does not reach them; see GET /api/admin/oidc/accounts.`);
	await createAuditLog(env, { action: "auth.oidc_uncovered_accounts", metadata });
}

/**
 * Fork (rc2 F1): the daily uncovered-accounts line when OIDC is configured but offboarding is off, a scheduled job of
 * its own because `runOidcAccessChecks` does nothing then. With offboarding on, that run writes the line; without OIDC
 * there is nothing to cover. Cheap: one indexed audit lookup per run once the day's line is written.
 */
export async function reportOidcCoverage(env: CloudflareEnv, now = new Date()): Promise<void> {
	if (!isOidcEnabled(env) || readOffboardingSettings(env).enabled) return;
	await reportUncoveredAccounts(env, now);
}
