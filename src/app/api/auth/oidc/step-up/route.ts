import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { verifySecondFactor } from "@/lib/auth/mfa";
import { getSessionTokenFromRequestHeaders, hashSessionToken } from "@/lib/auth/session";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { stepUpActionSchema } from "@/lib/validators";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { oidcStepUpPolicy } from "@/lib/auth/oidc/accounts";
import { OidcFlowError, startOidcFlow } from "@/lib/auth/oidc/flow";
import { markStepUpPending } from "@/lib/auth/oidc/identities";
import { safeNextPath } from "@/lib/auth/oidc/utils";

const NO_STORE = { "Cache-Control": "no-store" };

const startSchema = z.object({
	action: stepUpActionSchema,
	targetUserId: z.string().min(1).max(191).optional(),
	code: z.string().trim().min(6).max(32).optional(),
	returnTo: z.string().max(512),
});

/** Whether "Confirm with <provider>" can authorize `action` for this account, and whether it needs a code too. */
export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return authError("session_expired", 401);
	const config = isOidcEnabled(env) ? readOidcConfig(env) : null;
	const action = stepUpActionSchema.safeParse(new URL(request.url).searchParams.get("action"));
	if (!config || !action.success) return NextResponse.json({ available: false }, { headers: NO_STORE });
	const policy = oidcStepUpPolicy(config, auth.user, action.data);
	return NextResponse.json({ available: policy !== "refused", codeRequired: policy === "code", label: config.buttonLabel }, { headers: NO_STORE });
}

/**
 * Start a re-authentication at the provider for one named security action, like the passkey
 * `step-up/options`. The answer is the authorization URL for the page to navigate to; the flow cookie
 * binds it to this user, this session, this action and target, and the security version now, and the
 * callback mints the same step-up grant the password and passkey paths mint. When the account's rules
 * call for an authenticator code (see `oidcStepUpPolicy`) it is checked here, before leaving the app.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return authError("session_expired", 401);
	const config = isOidcEnabled(env) ? readOidcConfig(env) : null;
	if (!config) return authError("verification_failed", 404);
	if (!(await allowLoginAttempt(env, request))) return authError("rate_limited", 429, { "Retry-After": "60" });
	const parsed = startSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return authError("invalid_request", 400);
	const { action, targetUserId, code } = parsed.data;
	if (targetUserId && !action.startsWith("admin.")) return authError("invalid_request", 400);
	if (action.startsWith("admin.") && auth.user.role !== "admin") return authError("verification_failed", 403);
	const policy = oidcStepUpPolicy(config, auth.user, action);
	if (policy === "refused") return authError("verification_required", 409);
	if (policy === "code") {
		if (!code) return authError("verification_required", 401);
		if (!(await verifySecondFactor(env, auth.user, code))) return authError("code_mismatch", 401);
	}
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken) return authError("session_expired", 401);
	// Back to the page that asked, without any marker it carried from an earlier attempt.
	const returnTo = safeNextPath(parsed.data.returnTo, "/settings");
	const returnUrl = new URL(returnTo, "https://mailflare.invalid");
	returnUrl.searchParams.delete("oidc_step_up");
	returnUrl.searchParams.delete("oidc_step_up_error");
	try {
		const sessionHash = await hashSessionToken(sessionToken);
		// Fork: the provider ends its old session when it re-authenticates; hold that session's back-channel logout back.
		// A session whose logout is already held back is ended here instead.
		if (!(await markStepUpPending(env, sessionHash))) return authError("session_expired", 401);
		const { authorizationUrl, cookie } = await startOidcFlow(env, config, {
			mode: "step_up",
			next: returnTo,
			loginHint: auth.user.email,
			stepUp: {
				userId: auth.user.id,
				action,
				targetUserId: targetUserId ?? null,
				sessionHash,
				securityVersion: auth.user.securityVersion,
				codeVerified: policy === "code",
				returnTo: `${returnUrl.pathname}${returnUrl.search}${returnUrl.hash}`,
			},
		});
		const response = NextResponse.json({ url: authorizationUrl }, { headers: NO_STORE });
		response.headers.append("Set-Cookie", cookie);
		return response;
	} catch (error) {
		if (error instanceof OidcFlowError) return NextResponse.json({ error: "Single sign-on is unavailable", code: "sso_unavailable" }, { status: 503, headers: NO_STORE });
		throw error;
	}
}
