import { ssoVar, type SsoEnv } from "../sso-env";
export type OidcClaimValue = string | number | boolean;

export type OidcConfig = {
	issuer: string;
	clientId: string;
	clientSecret: string;
	label: string;
	requiredClaims: Record<string, OidcClaimValue>;
};

const LABEL_MAX = 40;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const warned = new Set<string>();

/** One warning per message per process. Messages are fixed text: never put a configured value in one. */
function warnOnce(message: string): void {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

/** https, or http on a loopback host (local development and tests). */
export function isAllowedIdpUrl(value: string): boolean {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return false;
	}
	if (url.protocol === "https:") return true;
	return url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);
}

/** A bare host such as `tenant.auth0.com` gets `https://` (`http://` on a loopback host); a full address is kept as it is. */
export function withIssuerScheme(value: string): string {
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return value;
	const host = value.split(/[/?#]/)[0].replace(/:\d+$/, "").toLowerCase();
	return `${LOOPBACK_HOSTS.has(host) ? "http" : "https"}://${value}`;
}

function parseRequiredClaims(raw: string | undefined): Record<string, OidcClaimValue> | null {
	if (!raw?.trim()) return {};
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
	const claims: Record<string, OidcClaimValue> = {};
	for (const [name, value] of Object.entries(parsed)) {
		if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return null;
		// "__proto__" cannot be stored as an own key by plain assignment, so the claim would vanish: refuse the whole value.
		if (name === "__proto__") return null;
		claims[name] = value;
	}
	return claims;
}

/**
 * The single sign-on configuration, or null when it is off. A half-set or malformed
 * configuration is also off (with a one-time warning), never a weaker check.
 */
export function getOidcConfig(
	env: SsoEnv,
): OidcConfig | null {
	const trimmedIssuer = ssoVar(env, "OIDC_ISSUER");
	const rawIssuer = trimmedIssuer ? withIssuerScheme(trimmedIssuer) : trimmedIssuer;
	if (!rawIssuer) return null;
	if (!isAllowedIdpUrl(rawIssuer)) {
		warnOnce("OIDC sign-in is off: COWORKINC_OIDC_ISSUER must be an https URL (http only on localhost, 127.0.0.1 or [::1]).");
		return null;
	}
	const clientId = ssoVar(env, "OIDC_CLIENT_ID");
	const clientSecret = ssoVar(env, "OIDC_CLIENT_SECRET");
	if (!clientId || !clientSecret) {
		warnOnce("OIDC sign-in is off: COWORKINC_OIDC_CLIENT_ID and COWORKINC_OIDC_CLIENT_SECRET must both be set.");
		return null;
	}
	const requiredClaims = parseRequiredClaims(ssoVar(env, "OIDC_REQUIRED_CLAIMS"));
	if (!requiredClaims) {
		warnOnce("OIDC sign-in is off: COWORKINC_OIDC_REQUIRED_CLAIMS must be a JSON object of strings, numbers and booleans.");
		return null;
	}
	return {
		issuer: rawIssuer.replace(/\/+$/, ""),
		clientId,
		clientSecret,
		label: Array.from(ssoVar(env, "OIDC_LABEL") ?? "").slice(0, LABEL_MAX).join("").trim() || "SSO",
		requiredClaims,
	};
}
