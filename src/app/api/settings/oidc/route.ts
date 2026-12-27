import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { readJsonBody } from "@/lib/http/request";
import { stepUpTokenSchema } from "@/lib/validators";
import { authError } from "@/lib/http/auth-error";
import { recordAuthActivity } from "@/lib/auth/activity";
import { deleteUserSessions, getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { hasPasswordHash } from "@/lib/auth/password";
import { isPasswordLoginEnabled } from "@/lib/auth/password-policy";
import { bumpSecurityVersion, consumeStepUpGrant } from "@/lib/auth/webauthn/grants";
import { countPasskeys } from "@/lib/auth/webauthn/credentials";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { unlinkIdentity } from "@/lib/auth/oidc/identities";
import { notFound } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

/** Unlinks the signed-in account from the identity provider. */
export async function DELETE(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return authError("session_expired", 401);
	const parsed = stepUpTokenSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!parsed.success || !sessionToken) return authError("verification_required", 400);

	// Checked before the grant is spent: a refusal must not cost the user their proof.
	const passwordWorks = isPasswordLoginEnabled(env) && hasPasswordHash(auth.user.passwordHash);
	if (!passwordWorks && (await countPasskeys(env, auth.user.id)) === 0) return authError("last_method", 409);

	if (!(await consumeStepUpGrant(env, { token: parsed.data.stepUpToken, userId: auth.user.id, sessionToken, action: "oidc.unlink" }))) {
		return authError("verification_required", 401);
	}
	if (!(await unlinkIdentity(env, auth.user.id, config.issuer))) return authError("invalid_request", 404);
	await bumpSecurityVersion(getDb(env), auth.user.id);
	// Unlinking answers a compromised IdP account: other sessions and every key end, this session stays.
	await deleteUserSessions(env, auth.user.id, sessionToken);
	await recordAuthActivity(env, { action: "auth.oidc_unlinked", userId: auth.user.id, request });
	return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
}
