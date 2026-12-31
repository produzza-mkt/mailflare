import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { consumeLoginChallenge, getLoginChallengeUserId } from "@/lib/auth/login-challenge";
import { completeLogin } from "@/lib/auth/login-response";
import { isForeignBrowserRequest } from "@/lib/auth/origin";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { getEnv } from "@/lib/cloudflare";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { phoneLinkRedeemSchema } from "@/lib/validators";

/**
 * The phone's side of `/api/auth/phone-link`. The first call names the account; only the one with `confirm`,
 * sent from a tap, spends the link and signs in. That keeps a link someone else sent from silently
 * signing the phone into their account.
 */
export async function POST(request: Request) {
	const env = getEnv();
	if (isForeignBrowserRequest(request)) return authError("verification_failed", 403);
	const parsed = phoneLinkRedeemSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return authError("invalid_request", 400);
	if (!(await allowLoginAttempt(env, request))) return authError("rate_limited", 429, { "Retry-After": "60" });

	const { token, confirm } = parsed.data;
	const userId = await getLoginChallengeUserId(env, token, "phone");
	if (!userId) return authError("setup_invalid", 401);
	const [user] = await getDb(env).select().from(users).where(eq(users.id, userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) return authError("account_disabled", 403);
	if (!confirm) return NextResponse.json({ email: user.email }, { headers: { "Cache-Control": "no-store" } });
	if (!(await consumeLoginChallenge(env, token, "phone"))) return authError("setup_invalid", 401);
	return completeLogin(env, request, user.id, { activity: "auth.phone_login", body: { method: "phone" } });
}
