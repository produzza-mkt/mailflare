import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { isSameOriginRequest } from "@/lib/auth/origin";
import { getUserFromSession, SESSION_COOKIE } from "@/lib/auth/session";
import { isOidcEnabled } from "@/lib/auth/oidc/config";
import { clearResultCookie, readOidcResult } from "@/lib/auth/oidc/flow";
import { readRequestCookie } from "@/lib/auth/oidc/utils";

const NO_STORE = { "Cache-Control": "no-store" };

function answer(body: Record<string, unknown>, status = 200): Response {
	const response = NextResponse.json(body, { status, headers: NO_STORE });
	response.headers.append("Set-Cookie", clearResultCookie());
	return response;
}

/**
 * Claims what the OIDC callback left in its signed result cookie, once, from this app's own page:
 * - `{ kind: "login" }`: the session token the callback's `completeLogin` set as the cookie (the web
 *   client mirrors it as its Bearer token, exactly like `/api/auth/switch`), or the pending second-step
 *   challenge for an account that requires one;
 * - `{ kind: "login" }` after a first sign-in of an unbound account with a password: the link token that
 *   `/api/auth/oidc/link` takes with that password (fork, rc2 L3);
 * - `{ kind: "step_up", action }`: the step-up grant, to the session it was minted for.
 */
export async function POST(request: Request) {
	const env = getEnv();
	if (!isOidcEnabled(env)) return new Response("Not found", { status: 404 });
	if (!isSameOriginRequest(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: NO_STORE });
	const body = (await request.json().catch(() => null)) as { kind?: unknown; action?: unknown } | null;
	const result = await readOidcResult(env, request);
	const expired = () => answer({ error: "This sign-in has expired. Start again.", code: "expired" }, 401);
	if (!result) return expired();

	if (body?.kind === "login" && result.kind === "session") {
		const token = readRequestCookie(request, SESSION_COOKIE);
		const user = await getUserFromSession(env, token);
		if (!token || !user || user.id !== result.userId || user.disabled || user.deletedAt) return expired();
		return answer({ ok: true, token, redirect: result.next });
	}
	if (body?.kind === "login" && result.kind === "mfa") {
		return answer({ ok: true, mfaRequired: true, challengeToken: result.challengeToken, methods: result.methods, redirect: result.next });
	}
	if (body?.kind === "login" && result.kind === "link") {
		// Fork (rc2 L3): the account is not bound yet and has a password; the page asks for it and sends it with this token.
		return answer({ ok: true, linkRequired: true, linkToken: result.linkToken, email: result.email, redirect: result.next });
	}
	if (body?.kind === "step_up" && result.kind === "step_up" && body.action === result.action) {
		const user = await getCurrentUser(env, request);
		if (!user || user.id !== result.userId) return expired();
		return answer({ stepUpToken: result.stepUpToken, action: result.action, targetUserId: result.targetUserId });
	}
	// A different kind of result is left for the page that asks for it.
	return NextResponse.json({ error: "Nothing to continue.", code: "expired" }, { status: 409, headers: NO_STORE });
}
