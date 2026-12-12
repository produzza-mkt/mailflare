import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { completeLogin } from "@/lib/auth/login-response";
import { createLoginChallenge } from "@/lib/auth/login-challenge";
import { getUserFromSession, hashSessionToken, SESSION_COOKIE } from "@/lib/auth/session";
import { createStepUpGrant, StaleStepUpProofError } from "@/lib/auth/webauthn/grants";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { findUserForClaims, oidcStepUpPolicy, resolveOidcAccount, secondFactorMethods } from "@/lib/auth/oidc/accounts";
import { clearFlowCookie, finishOidcFlow, OidcFlowError, readOidcFlow, resultCookie, type OidcFlowTokens } from "@/lib/auth/oidc/flow";
import { abandonStepUpSession, bindIdentity, finishStepUpSession, getIdentity, recordOidcSessionOrDiscard, recordProviderSignIn, rememberPendingSsoLogin, sameIdentity, sessionTokenFromLogin, type ProviderSignIn } from "@/lib/auth/oidc/identities";
import { applyProviderSignIn } from "@/lib/auth/oidc/sign-in";
import { loginErrorRedirect, redirectTo, stepUpErrorRedirect } from "@/lib/auth/oidc/responses";
import type { OidcConfig, OidcFlowState } from "@/lib/auth/oidc/types";
import { randomToken, readRequestCookie, withQuery } from "@/lib/auth/oidc/utils";

/**
 * The provider's redirect back. `state` must match the signed flow cookie (CSRF), the code is exchanged
 * with the PKCE verifier and the ID token is fully validated before any account is looked at. The flow
 * cookie is cleared on every outcome. Results reach the page through a signed httpOnly cookie that a
 * same-origin POST to `/api/auth/oidc/handover` claims: never through the URL.
 */
export async function GET(request: Request) {
	const env = getEnv();
	if (!isOidcEnabled(env)) return new Response("Not found", { status: 404 });
	const config = readOidcConfig(env);
	const flow = config ? await readOidcFlow(env, request) : null;
	if (!config) return loginErrorRedirect("unavailable");
	if (!flow) return loginErrorRedirect("expired");
	const fail = async (code: Parameters<typeof loginErrorRedirect>[0]) => {
		if (flow.mode === "step_up" && flow.stepUp) {
			// Fork: a back-channel logout held back during this step-up applies now that it did not finish.
			await abandonStepUpSession(env, flow.stepUp.sessionHash).catch(() => false);
			return stepUpErrorRedirect(flow.stepUp.returnTo, code);
		}
		return loginErrorRedirect(code, { add: flow.add });
	};
	if (!(await allowLoginAttempt(env, request))) return await fail("rate_limited");
	try {
		const tokens = await finishOidcFlow(config, flow, new URL(request.url).searchParams);
		return flow.mode === "step_up" ? await finishStepUp(env, request, config, flow, tokens) : await finishLogin(env, request, config, flow, tokens);
	} catch (error) {
		if (error instanceof OidcFlowError) return await fail(error.code);
		console.error("OIDC callback failed", error instanceof Error ? error.name : "unknown error");
		return await fail("unavailable");
	}
}

/** Offboarding is on but the provider sent no refresh token: the account cannot be checked (see docs/sso-oidc.md). */
function warnWithoutRefreshToken(config: OidcConfig, tokens: OidcFlowTokens) {
	if (config.offboarding.enabled && !tokens.refreshToken) console.warn("OIDC offboarding: the provider issued no refresh token, so this account is not monitored. Allow the offline_access scope at the provider.");
}

/** What this provider sign-in proved, for `applyProviderSignIn` now or once the sign-in is complete. */
function signInOf(tokens: OidcFlowTokens): ProviderSignIn {
	return { issuer: tokens.claims.iss, subject: tokens.claims.sub, sid: tokens.claims.sid, refreshToken: tokens.refreshToken, refreshExpiresIn: tokens.refreshExpiresIn };
}

async function finishLogin(env: CloudflareEnv, request: Request, config: OidcConfig, flow: OidcFlowState, tokens: OidcFlowTokens) {
	const { claims } = tokens;
	const account = await resolveOidcAccount(env, config, claims);
	if (!account.ok) return loginErrorRedirect(account.code, { add: flow.add });
	const { user } = account;
	// Fork (rc2 L3): nothing is bound, stored or reinstated until the sign-in is complete. The provider proved the
	// identity; what is still missing waits in `oidc_pending_logins` under a one-time token.
	if (account.confirm) {
		// An unbound account with a password: the person proves the local account with it (`/api/auth/oidc/link`).
		const linkToken = `oidc_link_${randomToken(32)}`;
		await rememberPendingSsoLogin(env, linkToken, user.id, signInOf(tokens));
		const cookie = await resultCookie(env, { kind: "link", userId: user.id, linkToken, email: user.email, next: flow.next, ...(flow.add ? { add: true } : {}) });
		return redirectTo(withQuery("/login", { ...(flow.add ? { add: "1" } : {}), sso: "link" }), [clearFlowCookie(), cookie]);
	}
	const methods = await secondFactorMethods(env, config, user);
	if (methods === null) return loginErrorRedirect("second_factor_unavailable", { add: flow.add });
	if (methods.length > 0) {
		// The provider proved the first step; the account's own second step finishes it through the
		// existing login challenge (`/api/auth/mfa/verify` or the passkey MFA routes), which then applies this sign-in
		// and records the session as a provider session, with this sid (rc2 M3, B3).
		const challengeToken = await createLoginChallenge(env, user.id);
		await rememberPendingSsoLogin(env, challengeToken, user.id, signInOf(tokens));
		const cookie = await resultCookie(env, { kind: "mfa", userId: user.id, challengeToken, methods, next: flow.next, ...(flow.add ? { add: true } : {}) });
		return redirectTo(withQuery("/login", { ...(flow.add ? { add: "1" } : {}), sso: "mfa" }), [clearFlowCookie(), cookie]);
	}
	// No further step: the sign-in is complete. Bind, reinstate, store the refresh token.
	const applied = await applyProviderSignIn(env, config, user.id, signInOf(tokens));
	if (!applied.ok) return loginErrorRedirect(applied.code, { add: flow.add });
	warnWithoutRefreshToken(config, tokens);
	// `completeLogin` is the one place a verified sign-in becomes a session; reuse its cookies on a redirect.
	const login = await completeLogin(env, request, user.id);
	const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
	// Fail closed if the session cookie did not come through (a runtime without getSetCookie).
	if (!cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))) {
		console.error("OIDC sign-in could not carry the session cookie onto the redirect");
		return loginErrorRedirect("unavailable", { add: flow.add });
	}
	// Remember the provider session (`sid`) behind this web session, for back-channel logout. Fork (rc2 M3): fail closed,
	// a provider session that a logout at the provider cannot reach is not handed out.
	if (!(await recordOidcSessionOrDiscard(env, user.id, sessionTokenFromLogin(login), claims.sid))) return loginErrorRedirect("unavailable", { add: flow.add });
	const cookie = await resultCookie(env, { kind: "session", userId: user.id, next: flow.next });
	return redirectTo("/login/sso", [clearFlowCookie(), ...cookies, cookie]);
}

async function finishStepUp(env: CloudflareEnv, request: Request, config: OidcConfig, flow: OidcFlowState, tokens: OidcFlowTokens) {
	const { claims } = tokens;
	const binding = flow.stepUp;
	if (!binding) return loginErrorRedirect("invalid");
	const fail = async (code: Parameters<typeof stepUpErrorRedirect>[1]) => {
		await abandonStepUpSession(env, binding.sessionHash);
		return stepUpErrorRedirect(binding.returnTo, code);
	};
	// The grant is bound to the session that started the step-up; the browser must still carry it.
	const sessionToken = readRequestCookie(request, SESSION_COOKIE);
	if (!sessionToken || (await hashSessionToken(sessionToken)) !== binding.sessionHash) return fail("session_changed");
	const user = await getUserFromSession(env, sessionToken);
	if (!user || user.id !== binding.userId) return fail("session_changed");
	if (user.disabled || user.deletedAt) return fail("account_disabled");
	// The provider account must be this account: its bound identity, or (not bound yet) the same verified address.
	// An open session of the account is the proof of possession, so this is how an account with a password or an admin
	// binds itself (docs/sso-oidc.md, "Binding"); the binding is written only once the step-up's own rules passed.
	const identity = await getIdentity(env, user.id);
	if (identity) {
		if (!sameIdentity(identity, claims.iss, claims.sub)) return fail("wrong_account");
	} else {
		const found = await findUserForClaims(env, claims);
		if ("code" in found) return fail(found.code);
		if (found.email !== user.email.trim().toLowerCase()) return fail("wrong_account");
	}
	const policy = oidcStepUpPolicy(config, user, binding.action);
	if (policy === "refused" || (policy === "code" && !binding.codeVerified)) return fail("second_factor_unavailable");
	if (!identity && !(await bindIdentity(env, user.id, claims.iss, claims.sub))) return fail("wrong_account");
	let stepUpToken: string;
	try {
		stepUpToken = await createStepUpGrant(env, {
			userId: user.id,
			sessionToken,
			action: binding.action,
			targetUserId: binding.targetUserId,
			expectedActorSecurityVersion: binding.securityVersion,
		});
	} catch (error) {
		return fail(error instanceof StaleStepUpProofError ? "session_changed" : "invalid");
	}
	await recordProviderSignIn(env, user.id, tokens);
	warnWithoutRefreshToken(config, tokens);
	// Fork: the session now follows the provider session this step-up created, and the hold on its logout ends.
	await finishStepUpSession(env, binding.sessionHash, claims.sid);
	const cookie = await resultCookie(env, { kind: "step_up", userId: user.id, stepUpToken, action: binding.action, targetUserId: binding.targetUserId });
	return redirectTo(withQuery(binding.returnTo, { oidc_step_up: binding.action }), [clearFlowCookie(), cookie]);
}
