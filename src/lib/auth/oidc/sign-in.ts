import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import type { OidcConfig, OidcErrorCode } from "./types";
import { readOffboardingSettings } from "./config";
import {
	bindIdentity,
	getIdentity,
	peekPendingSsoLogin,
	pendingSignIn,
	recordOidcSessionOrDiscard,
	recordProviderSignIn,
	sameIdentity,
	sessionTokenFromLogin,
	takePendingSsoLogin,
	type PendingSsoLogin,
	type ProviderSignIn,
} from "./identities";
import { mayReinstateAfterSignIn, reinstateAfterSignIn } from "./offboarding";

/**
 * Fork (rc2 L3, docs/sso-oidc.md "Binding"): what a provider sign-in changes on the account, applied in one place and
 * only once the sign-in is complete (provider, local password confirmation when one was asked for, and the account's
 * own second factor):
 * - the account is bound to the identity (`iss`+`sub`) if it is not bound yet; bound to another identity: refused;
 * - an offboarding suspension is lifted (`OIDC_OFFBOARDING_AUTO_REINSTATE`), any other disabled account is refused;
 * - the refresh token is stored and a pending refusal of the access check is cleared.
 *
 * The callers decided beforehand that this sign-in may bind (`resolveOidcAccount`); this re-reads the account so a
 * change in between (another binding, an admin disabling the account) fails closed.
 */
export async function applyProviderSignIn(env: CloudflareEnv, config: Pick<OidcConfig, "offboarding">, userId: string, signIn: ProviderSignIn): Promise<{ ok: true } | { ok: false; code: OidcErrorCode }> {
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB } as CloudflareEnv);
	const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
	if (!user || user.deletedAt) return { ok: false, code: "account_disabled" };
	const identity = await getIdentity(env, userId);
	if (identity) {
		if (!sameIdentity(identity, signIn.issuer, signIn.subject)) return { ok: false, code: "wrong_account" };
		if (user.disabled && !(await reinstateAfterSignIn(env, config, identity))) return { ok: false, code: "account_disabled" };
	} else {
		if (user.disabled) return { ok: false, code: "account_disabled" };
		if (!(await bindIdentity(env, userId, signIn.issuer, signIn.subject))) return { ok: false, code: "wrong_account" };
	}
	await recordProviderSignIn(env, userId, signIn);
	return { ok: true };
}

/**
 * The second-step routes refuse a disabled account. One exception: the second step of a provider sign-in that will
 * lift an offboarding suspension (the account stays disabled until that step succeeds, rc2 B3).
 */
export async function secondStepMayReinstate(env: CloudflareEnv, challengeToken: string, userId: string): Promise<boolean> {
	const pending = await peekPendingSsoLogin(env, challengeToken);
	if (!pending || pending.userId !== userId || !pending.issuer || !pending.subject) return false;
	const identity = await getIdentity(env, userId);
	return !!identity && sameIdentity(identity, pending.issuer, pending.subject) && mayReinstateAfterSignIn({ offboarding: readOffboardingSettings(env) }, identity);
}

export type PendingSecondStep = { ok: true; pending: PendingSsoLogin | null } | { ok: false };

/**
 * Called by a second-step route once the factor is proven and the challenge consumed, before `completeLogin`: a
 * provider sign-in waiting on this challenge is applied now (`applyProviderSignIn`). `{ ok: true, pending: null }`
 * for a challenge the provider sign-in did not issue (a password sign-in).
 */
export async function applyPendingSecondStep(env: CloudflareEnv, challengeToken: string, userId: string): Promise<PendingSecondStep> {
	const pending = await takePendingSsoLogin(env, challengeToken);
	if (!pending) return { ok: true, pending: null };
	if (pending.userId !== userId) return { ok: false };
	const signIn = await pendingSignIn(env, pending);
	if (signIn && !(await applyProviderSignIn(env, { offboarding: readOffboardingSettings(env) }, userId, signIn)).ok) return { ok: false };
	return { ok: true, pending };
}

/**
 * After `completeLogin`: the web session of a provider sign-in is recorded as a provider session (`oidc_sessions`, with
 * its `sid`), or deleted when that cannot be done (rc2 M3, fail closed). True when there is nothing to record.
 */
export async function recordPendingSession(env: CloudflareEnv, pending: PendingSsoLogin | null, userId: string, login: Response): Promise<boolean> {
	if (!pending) return true;
	return recordOidcSessionOrDiscard(env, userId, sessionTokenFromLogin(login), pending.sid);
}
