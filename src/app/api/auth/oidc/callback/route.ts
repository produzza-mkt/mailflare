import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { completeLogin } from "@/lib/auth/login-response";
import { createLoginChallenge } from "@/lib/auth/login-challenge";
import { getUserFromSession, hashSessionToken, SESSION_COOKIE } from "@/lib/auth/session";
import { createStepUpGrant, StaleStepUpProofError } from "@/lib/auth/webauthn/grants";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { findUserForClaims, oidcStepUpPolicy, resolveOidcAccount, secondFactorMethods } from "@/lib/auth/oidc/accounts";
import { clearFlowCookie, finishOidcFlow, OidcFlowError, readOidcFlow, resultCookie } from "@/lib/auth/oidc/flow";
import { loginErrorRedirect, redirectTo, stepUpErrorRedirect } from "@/lib/auth/oidc/responses";
import type { OidcConfig, OidcFlowState } from "@/lib/auth/oidc/types";
import { readRequestCookie, withQuery } from "@/lib/auth/oidc/utils";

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
	const fail = (code: Parameters<typeof loginErrorRedirect>[0]) =>
		flow.mode === "step_up" && flow.stepUp ? stepUpErrorRedirect(flow.stepUp.returnTo, code) : loginErrorRedirect(code, { add: flow.add });
	if (!(await allowLoginAttempt(env, request))) return fail("rate_limited");
	try {
		const claims = await finishOidcFlow(config, flow, new URL(request.url).searchParams);
		return flow.mode === "step_up" ? await finishStepUp(env, request, config, flow, claims) : await finishLogin(env, request, config, flow, claims);
	} catch (error) {
		if (error instanceof OidcFlowError) return fail(error.code);
		console.error("OIDC callback failed", error instanceof Error ? error.name : "unknown error");
		return fail("unavailable");
	}
}

async function finishLogin(env: CloudflareEnv, request: Request, config: OidcConfig, flow: OidcFlowState, claims: Awaited<ReturnType<typeof finishOidcFlow>>) {
	const account = await resolveOidcAccount(env, config, claims);
	if (!account.ok) return loginErrorRedirect(account.code, { add: flow.add });
	const { user } = account;
	const methods = await secondFactorMethods(env, config, user);
	if (methods === null) return loginErrorRedirect("second_factor_unavailable", { add: flow.add });
	if (methods.length > 0) {
		// The provider proved the first step; the account's own second step finishes it through the
		// existing login challenge (`/api/auth/mfa/verify` or the passkey MFA routes).
		const challengeToken = await createLoginChallenge(env, user.id);
		const cookie = await resultCookie(env, { kind: "mfa", userId: user.id, challengeToken, methods, next: flow.next, ...(flow.add ? { add: true } : {}) });
		return redirectTo(withQuery("/login", { ...(flow.add ? { add: "1" } : {}), sso: "mfa" }), [clearFlowCookie(), cookie]);
	}
	// `completeLogin` is the one place a verified sign-in becomes a session; reuse its cookies on a redirect.
	const login = await completeLogin(env, request, user.id);
	const cookies = typeof login.headers.getSetCookie === "function" ? login.headers.getSetCookie() : [];
	// Fail closed if the session cookie did not come through (a runtime without getSetCookie).
	if (!cookies.some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))) {
		console.error("OIDC sign-in could not carry the session cookie onto the redirect");
		return loginErrorRedirect("unavailable", { add: flow.add });
	}
	const cookie = await resultCookie(env, { kind: "session", userId: user.id, next: flow.next });
	return redirectTo("/login/sso", [clearFlowCookie(), ...cookies, cookie]);
}

async function finishStepUp(env: CloudflareEnv, request: Request, config: OidcConfig, flow: OidcFlowState, claims: Awaited<ReturnType<typeof finishOidcFlow>>) {
	const binding = flow.stepUp;
	if (!binding) return loginErrorRedirect("invalid");
	const fail = (code: Parameters<typeof stepUpErrorRedirect>[1]) => stepUpErrorRedirect(binding.returnTo, code);
	// The grant is bound to the session that started the step-up; the browser must still carry it.
	const sessionToken = readRequestCookie(request, SESSION_COOKIE);
	if (!sessionToken || (await hashSessionToken(sessionToken)) !== binding.sessionHash) return fail("session_changed");
	const user = await getUserFromSession(env, sessionToken);
	if (!user || user.id !== binding.userId) return fail("session_changed");
	if (user.disabled || user.deletedAt) return fail("account_disabled");
	// The provider account must be this account: the same verified address.
	const found = await findUserForClaims(env, claims);
	if ("code" in found) return fail(found.code);
	if (found.email !== user.email.trim().toLowerCase()) return fail("wrong_account");
	const policy = oidcStepUpPolicy(config, user, binding.action);
	if (policy === "refused" || (policy === "code" && !binding.codeVerified)) return fail("second_factor_unavailable");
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
	const cookie = await resultCookie(env, { kind: "step_up", userId: user.id, stepUpToken, action: binding.action, targetUserId: binding.targetUserId });
	return redirectTo(withQuery(binding.returnTo, { oidc_step_up: binding.action }), [clearFlowCookie(), cookie]);
}
