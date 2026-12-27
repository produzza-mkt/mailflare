import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { isForeignBrowserRequest } from "@/lib/auth/origin";
import { getCurrentUser } from "@/lib/auth/cookies";
import { SESSION_COOKIE, getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { consumeStepUpGrant } from "@/lib/auth/webauthn/grants";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { OidcError, buildAuthorizationUrl, getDiscovery, pkceChallenge } from "@/lib/auth/oidc/protocol";
import { createAttempt, readOidcBindings, setOidcCookie } from "@/lib/auth/oidc/attempts";
import { withOidcReason, type OidcReason } from "@/lib/auth/oidc/reasons";
import { getLinkedIdentity } from "@/lib/auth/oidc/identities";
import { LOGIN_FAILED, callbackUrl, appRedirect, notFound, redirectResponse } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

function sessionCookieToken(request: Request): string | undefined {
	const match = (request.headers.get("Cookie") ?? "").match(new RegExp(`(?:^|;\\s*)${SESSION_COOKIE}=([^;]+)`));
	if (!match) return undefined;
	try {
		return decodeURIComponent(match[1]);
	} catch {
		return undefined;
	}
}

const reasonOf = (error: unknown) => (error instanceof OidcError ? error.reason : "internal");

/** Starts a sign-in: only the `login` purpose is reachable by GET, so no grant ever travels in a URL. */
export async function GET(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	const purpose = new URL(request.url).searchParams.get("purpose");
	if (purpose !== null && purpose !== "login") return notFound();
	if (!(await allowLoginAttempt(env, request))) {
		console.warn("OIDC sign-in refused: rate_limited");
		return appRedirect(env, request, withOidcReason(LOGIN_FAILED, "rate_limited"));
	}
	try {
		const discovery = await getDiscovery(config);
		const attempt = await createAttempt(env, { purpose: "login" });
		const url = buildAuthorizationUrl(discovery, config, {
			redirectUri: callbackUrl(env, request),
			state: attempt.state,
			nonce: attempt.nonce,
			codeChallenge: await pkceChallenge(attempt.codeVerifier),
		});
		const headers = new Headers();
		setOidcCookie(headers, attempt.binding, readOidcBindings(request));
		return redirectResponse(url, headers);
	} catch (error) {
		console.warn(`OIDC sign-in refused: ${reasonOf(error)}`);
		return appRedirect(env, request, withOidcReason(LOGIN_FAILED, reasonOf(error) as OidcReason));
	}
}

/** Starts linking the signed-in account, or confirming it is still them (`step_up`); for a link the one-time step-up grant travels in the body and the IdP URL comes back as JSON. */
export async function POST(request: Request) {
	const env = getEnv();
	const config = getOidcConfig(env);
	if (!config) return notFound();
	if (!(await allowLoginAttempt(env, request))) {
		console.warn("OIDC link refused: rate_limited");
		return authError("rate_limited", 429, { "Retry-After": "60" });
	}
	if (isForeignBrowserRequest(request)) return authError("verification_failed", 403);
	let body: { purpose?: unknown; stepUpToken?: unknown } | null;
	try {
		body = await readJsonBody<{ purpose?: unknown; stepUpToken?: unknown } | null>(request, 4 * 1024);
	} catch {
		return authError("invalid_request", 400);
	}
	const stepUpToken = body?.stepUpToken;
	if (
		!body ||
		typeof body !== "object" ||
		(body.purpose !== "step_up" &&
			(body.purpose !== "link" || typeof stepUpToken !== "string" || stepUpToken.length < 8 || stepUpToken.length > 200))
	) {
		return authError("invalid_request", 400);
	}

	const user = await getCurrentUser(env, request);
	if (!user) return authError("session_expired", 401);
	// The callback is a cross-site GET that can only see the cookie, so the session must be that cookie.
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!sessionToken || sessionToken !== sessionCookieToken(request)) return authError("session_expired", 401);

	const stepUp = body.purpose === "step_up";
	if (stepUp && !(await getLinkedIdentity(env, user.id, config.issuer))) return authError("verification_failed", 403);

	try {
		let discovery;
		try {
			// Before the grant is spent, so a down IdP does not burn it.
			discovery = await getDiscovery(config);
		} catch (error) {
			console.warn(`OIDC link refused: ${reasonOf(error)}`);
			return authError("oidc_failed", 502);
		}
		const granted = stepUp || await consumeStepUpGrant(env, { token: stepUpToken as string, userId: user.id, sessionToken, action: "oidc.link" });
		if (!granted) return authError("verification_required", 401);
		const attempt = await createAttempt(env, { purpose: stepUp ? "step_up" : "link", userId: user.id });
		const url = buildAuthorizationUrl(discovery, config, {
			redirectUri: callbackUrl(env, request),
			state: attempt.state,
			nonce: attempt.nonce,
			codeChallenge: await pkceChallenge(attempt.codeVerifier),
			reauthenticate: stepUp,
		});
		const response = NextResponse.json({ ok: true, url });
		response.headers.set("Cache-Control", "no-store");
		setOidcCookie(response.headers, attempt.binding, readOidcBindings(request));
		return response;
	} catch (error) {
		console.warn(`OIDC link refused: ${reasonOf(error)}`);
		return authError("oidc_failed", 502);
	}
}
