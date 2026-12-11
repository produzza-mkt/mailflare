import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { oidcLogoutJtis } from "@/db/schema";
import { getClientIp } from "@/lib/auth/client-ip";
import { readRawBody } from "@/lib/http/request";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { LOGOUT_TOKEN_MAX_AGE_SECONDS, LogoutTokenError, validateLogoutToken } from "@/lib/auth/oidc/logout-token";
import { applyBackchannelLogout } from "@/lib/auth/oidc/offboarding";
import { getProviderKeys, getProviderMetadata } from "@/lib/auth/oidc/provider";
import type { Jwk } from "@/lib/auth/oidc/types";

/**
 * Fork: OpenID Connect Back-Channel Logout 1.0 (docs/sso-oidc.md, "Offboarding"). The provider POSTs a signed logout
 * token here when a provider session ends (sign-out, an admin ending it, expiry, and on Authentik 2026.8 and later the
 * user's deactivation). Answered only with `OIDC_BACKCHANNEL_LOGOUT` on; 404 otherwise.
 *
 * - A valid token always gets the same empty 200, whether or not it names an account here: no oracle for who exists.
 * - An invalid one gets 400 `invalid_request`, and spends this address's sign-in budget (429 once it is spent), so
 *   forged tokens are limited without ever throttling the provider's valid ones.
 * - A provider that cannot be reached (discovery or keys) gets 503, so it retries.
 */

const MAX_BODY_BYTES = 32 * 1024;
const NO_STORE = { "Cache-Control": "no-store" };
/** An unknown `kid` in a logout token refetches the keys at most once a minute: forged tokens cost the attacker nothing. */
const FORCED_JWKS_REFRESH_MS = 60_000;
const lastForcedJwksRefresh = new Map<string, number>();

const invalid = () => Response.json({ error: "invalid_request" }, { status: 400, headers: NO_STORE });

async function spendFailureBudget(env: CloudflareEnv, request: Request): Promise<boolean> {
	if (!env.LOGIN_RATE_LIMIT) return true;
	try {
		return (await env.LOGIN_RATE_LIMIT.limit({ key: `oidc-logout:${getClientIp(request) ?? "unknown"}` })).success;
	} catch {
		return true;
	}
}

async function hashJti(issuer: string, jti: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${issuer}\n${jti}`));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function POST(request: Request) {
	const env = getEnv();
	if (!isOidcEnabled(env)) return new Response("Not found", { status: 404 });
	const config = readOidcConfig(env);
	if (!config?.backchannelLogout) return new Response("Not found", { status: 404 });

	const refuse = async (reason: string) => {
		console.warn(`OIDC back-channel logout refused: ${reason}`);
		return (await spendFailureBudget(env, request)) ? invalid() : Response.json({ error: "rate_limited" }, { status: 429, headers: { ...NO_STORE, "Retry-After": "60" } });
	};
	const type = (request.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
	if (type !== "application/x-www-form-urlencoded") return refuse("not a form post");
	let token: string | null;
	try {
		token = new URLSearchParams(new TextDecoder().decode(await readRawBody(request, MAX_BODY_BYTES))).get("logout_token");
	} catch {
		return refuse("body too large or unreadable");
	}
	if (!token) return refuse("no logout_token");

	let metadata;
	try {
		metadata = await getProviderMetadata(config);
	} catch {
		return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { ...NO_STORE, "Retry-After": "60" } });
	}
	const getKeys = async (refresh: boolean): Promise<Jwk[]> => {
		if (refresh) {
			const last = lastForcedJwksRefresh.get(metadata.jwks_uri) ?? 0;
			if (Date.now() - last < FORCED_JWKS_REFRESH_MS) return getProviderKeys(metadata.jwks_uri);
			lastForcedJwksRefresh.set(metadata.jwks_uri, Date.now());
		}
		return getProviderKeys(metadata.jwks_uri, { refresh });
	};
	let claims;
	try {
		claims = await validateLogoutToken(token, { issuer: metadata.issuer, clientId: config.clientId, getKeys });
	} catch (error) {
		if (error instanceof LogoutTokenError) return refuse(error.reason);
		// Keys could not be fetched: not the token's fault.
		return Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { ...NO_STORE, "Retry-After": "60" } });
	}
	// Replay: each jti is accepted once while a token carrying it could still be accepted.
	try {
		await getDb(env).insert(oidcLogoutJtis).values({ id: await hashJti(claims.iss, claims.jti), expiresAt: new Date((claims.iat + LOGOUT_TOKEN_MAX_AGE_SECONDS + 120) * 1000) });
	} catch {
		return refuse("replayed jti");
	}
	await applyBackchannelLogout(env, claims);
	return new Response(null, { status: 200, headers: NO_STORE });
}
