import { NextResponse } from "next/server";
import { and, eq, ne } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, sessions } from "@/db/schema";
import { requireSessionUser } from "@/lib/api/auth";
import { recordAuthActivity } from "@/lib/auth/activity";
import { createLoginChallenge } from "@/lib/auth/login-challenge";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { deletePendingSignIns, getSessionTokenFromRequestHeaders, hashSessionToken } from "@/lib/auth/session";
import { consumeStepUpGrant } from "@/lib/auth/webauthn/grants";
import { getEnv } from "@/lib/cloudflare";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { phoneLinkCreateSchema } from "@/lib/validators";

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * A one-time link (shown as a QR code) that signs the same person in on a phone. It stands in for the whole
 * sign-in, so it needs a fresh step-up grant. The token goes in the fragment, which browsers never send.
 */
export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const parsed = phoneLinkCreateSchema.safeParse(await readJsonBody(request, 16 * 1024).catch(() => null));
	if (!parsed.success) return authError("invalid_request", 400);
	// The request's own host may be a bind address, so the link is only built from the configured one.
	const origin = env.APP_URL?.trim().replace(/\/+$/, "");
	if (!origin) return NextResponse.json({ error: "Set APP_URL to this install's public address first", code: "app_url_required" }, { status: 409 });
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!parsed.data.stepUpToken || !sessionToken) return authError("verification_required", 400);
	if (!(await consumeStepUpGrant(env, { token: parsed.data.stepUpToken, userId: auth.user.id, sessionToken, action: "phone_link.create" }))) {
		return authError("verification_required", 401);
	}
	// A new code replaces the one shown before.
	await deletePendingSignIns(env, auth.user.id);
	const token = await createLoginChallenge(env, auth.user.id, "phone");
	await recordAuthActivity(env, { action: "auth.phone_link_created", userId: auth.user.id, request });
	return NextResponse.json({ url: `${origin}/phone#${token}` }, { headers: NO_STORE });
}

/** A lost phone: ends every other browser session and mobile app of this person, and any code not used yet. App passwords and API keys are kept. */
export async function DELETE(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken) return authError("session_expired", 401);
	const db = getDb(env);
	await deletePendingSignIns(env, auth.user.id);
	await db.delete(apiKeys).where(and(eq(apiKeys.userId, auth.user.id), eq(apiKeys.kind, "device")));
	await db.delete(sessions).where(and(eq(sessions.userId, auth.user.id), ne(sessions.tokenHash, await hashSessionToken(sessionToken))));
	await recordAuthActivity(env, { action: "auth.other_sessions_ended", userId: auth.user.id, request });
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
