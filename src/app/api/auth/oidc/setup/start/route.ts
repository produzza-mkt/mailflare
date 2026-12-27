import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { isForeignBrowserRequest } from "@/lib/auth/origin";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { buildAuthorizationUrl, getDiscovery, pkceChallenge } from "@/lib/auth/oidc/protocol";
import { createAttempt, readOidcBindings, setOidcCookie } from "@/lib/auth/oidc/attempts";
import { readSetupLink } from "@/lib/auth/oidc/setup";
import { callbackUrl, notFound } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

/** Starts linking the account a setup link belongs to; the token travels in the body and the IdP address comes back as JSON. */
export async function POST(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	if (!(await allowLoginAttempt(env, request))) return authError("rate_limited", 429, { "Retry-After": "60" });
	if (isForeignBrowserRequest(request)) return authError("verification_failed", 403);
	let body: { token?: unknown } | null;
	try {
		body = await readJsonBody<{ token?: unknown } | null>(request, 4 * 1024);
	} catch {
		return authError("invalid_request", 400);
	}
	const token = body?.token;
	if (typeof token !== "string" || token.length < 8 || token.length > 200) return authError("invalid_request", 400);
	const link = await readSetupLink(env, token);
	if (!link) return NextResponse.json({ error: "This setup link is not valid any more. Ask your admin for a new one.", code: "setup_link_invalid" }, { status: 410 });
	try {
		const discovery = await getDiscovery(config);
		const attempt = await createAttempt(env, { purpose: "setup", userId: link.userId });
		const url = buildAuthorizationUrl(discovery, config, {
			redirectUri: callbackUrl(env, request),
			state: attempt.state,
			nonce: attempt.nonce,
			codeChallenge: await pkceChallenge(attempt.codeVerifier),
		});
		const response = NextResponse.json({ ok: true, url });
		response.headers.set("Cache-Control", "no-store");
		setOidcCookie(response.headers, attempt.binding, readOidcBindings(request));
		return response;
	} catch (error) {
		console.warn("OIDC setup refused", error instanceof Error ? error.message : error);
		return authError("oidc_failed", 502);
	}
}
