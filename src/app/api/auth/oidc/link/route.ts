import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { verifyTurnstileToken } from "@/lib/auth/turnstile";
import { verifyPassword } from "@/lib/auth/password";
import { createLoginChallenge } from "@/lib/auth/login-challenge";
import { completeLogin } from "@/lib/auth/login-response";
import { isForeignBrowserRequest } from "@/lib/auth/origin";
import { readJsonBody } from "@/lib/http/request";
import { authError } from "@/lib/http/auth-error";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { secondFactorMethods } from "@/lib/auth/oidc/accounts";
import { getIdentity, movePendingSsoLogin, pendingSignIn, sameIdentity, takePendingSsoLogin } from "@/lib/auth/oidc/identities";
import { applyProviderSignIn, recordPendingSession } from "@/lib/auth/oidc/sign-in";

const linkSchema = z.object({ linkToken: z.string().min(16).max(200), password: z.string().min(1).max(1024) });

/**
 * Fork (rc2 L3, docs/sso-oidc.md "Binding"): the first provider sign-in of an account that has a password, and is not
 * bound to a provider identity yet, binds it only once the person proves the local account with that password. The
 * callback left the provider sign-in pending under a one-time link token (handed to the page by the handover).
 *
 * - The token is single use: a wrong password spends it, so each guess costs a full provider sign-in. The login rate
 *   limiter and Turnstile (when configured) apply on top, as on `/api/auth/login` (rc2 F1); both are checked before
 *   the token is spent.
 * - The account is the one the provider sign-in named; the page cannot pick another.
 * - An account that requires a second factor gets the usual login challenge, and the binding waits for it
 *   (`/api/auth/mfa/verify`, `/api/auth/passkey/mfa/verify`).
 * - `OIDC_DISABLE_PASSWORD_LOGIN` does not apply: this is a provider sign-in, the password is only the proof.
 */
export async function POST(request: Request) {
	const env = getEnv();
	if (!isOidcEnabled(env)) return new Response("Not found", { status: 404 });
	if (isForeignBrowserRequest(request)) return authError("verification_failed", 403);
	const body = await readJsonBody(request, 16 * 1024).catch(() => null);
	const parsed = linkSchema.safeParse(body);
	if (!parsed.success) return authError("invalid_request", 400);
	if (!(await allowLoginAttempt(env, request))) return authError("rate_limited", 429, { "Retry-After": "60" });
	if (!(await verifyTurnstileToken(env, request, (body as Record<string, unknown>).turnstileToken))) return authError("verification_failed", 400);
	const config = readOidcConfig(env);
	if (!config) return authError("session_expired", 401);

	const pending = await takePendingSsoLogin(env, parsed.data.linkToken);
	const signIn = pending ? await pendingSignIn(env, pending) : null;
	if (!pending || !signIn) return authError("session_expired", 401);
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB } as CloudflareEnv);
	const [user] = await db.select().from(users).where(eq(users.id, pending.userId)).limit(1);
	if (!user || !verifyPassword(parsed.data.password, user.passwordHash)) return authError("password_incorrect", 401);
	if (user.disabled || user.deletedAt) return authError("account_disabled", 403);
	// Bound in the meantime (a step-up, the operator): only to this same identity.
	const identity = await getIdentity(env, user.id);
	if (identity && !sameIdentity(identity, signIn.issuer, signIn.subject)) return authError("verification_failed", 409);

	const methods = await secondFactorMethods(env, config, user);
	if (methods === null) return authError("verification_required", 409);
	if (methods.length > 0) {
		const challengeToken = await createLoginChallenge(env, user.id);
		await movePendingSsoLogin(env, pending, challengeToken);
		return NextResponse.json({ ok: true, mfaRequired: true, challengeToken, methods }, { headers: { "Cache-Control": "no-store" } });
	}
	const applied = await applyProviderSignIn(env, config, user.id, signIn);
	if (!applied.ok) return authError(applied.code === "account_disabled" ? "account_disabled" : "verification_failed", applied.code === "account_disabled" ? 403 : 409);
	const response = await completeLogin(env, request, user.id);
	if (!(await recordPendingSession(env, pending, user.id, response))) return authError("session_expired", 503);
	return response;
}
