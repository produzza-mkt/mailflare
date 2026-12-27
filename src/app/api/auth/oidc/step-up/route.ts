import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";
import { oidcStepUpSchema } from "@/lib/validators";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { createStepUpGrant, StaleStepUpProofError } from "@/lib/auth/webauthn/grants";
import { verifySecondFactor } from "@/lib/auth/mfa";
import { authError } from "@/lib/http/auth-error";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { consumeTicket, readOidcBindings, removeOidcBinding } from "@/lib/auth/oidc/attempts";
import { getLinkedIdentity } from "@/lib/auth/oidc/identities";
import { notFound } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

/**
 * Re-authenticates the current session for one named security change, with a fresh provider sign-in in place of
 * the password. Every other rule is the one of `/api/auth/step-up`.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return authError("session_expired", 401);
	const { user } = auth;
	if (!(await allowLoginAttempt(env, request))) return authError("rate_limited", 429, { "Retry-After": "60" });
	const parsed = oidcStepUpSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return authError("verification_required", 400);
	const { action, targetUserId, code, ticket } = parsed.data;
	if (targetUserId && !action.startsWith("admin.")) return authError("invalid_request", 400);
	if (action.startsWith("admin.") && user.role !== "admin") return authError("verification_failed", 403);
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken) return authError("session_expired", 401);

	// Spent before the code is checked, so one provider sign-in never buys more than one guess.
	const claimed = await consumeTicket(env, { ticket, bindings: readOidcBindings(request), purpose: "step_up_ticket" });
	if (!claimed || claimed.userId !== user.id) return authError("oidc_failed", 401);
	const answer = (response: NextResponse) => {
		removeOidcBinding(response.headers, request, claimed.binding);
		return response;
	};
	// The link may have been removed since the callback.
	if (!(await getLinkedIdentity(env, user.id, config.issuer))) return answer(authError("verification_failed", 403));
	if (user.requireSecondFactor || (action === "mfa.disable" && user.totpEnabled)) {
		if (!code) return answer(authError("verification_required", 401));
		if (!(await verifySecondFactor(env, user, code))) return answer(authError("code_mismatch", 401));
	}
	try {
		const stepUpToken = await createStepUpGrant(env, {
			userId: user.id,
			sessionToken,
			action,
			targetUserId,
			expectedActorSecurityVersion: user.securityVersion,
		});
		return answer(NextResponse.json({ stepUpToken }, { headers: { "Cache-Control": "no-store" } }));
	} catch (error) {
		if (error instanceof StaleStepUpProofError) return answer(authError("verification_required", 409));
		return answer(authError("invalid_request", 400));
	}
}
