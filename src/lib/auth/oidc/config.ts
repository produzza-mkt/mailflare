import type { OidcConfig } from "./types";

/** Thrown when OIDC is switched on (`OIDC_ISSUER` set) but the rest of its configuration is unusable. */
export class OidcConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OidcConfigError";
	}
}

export const DEFAULT_OIDC_SCOPES = "openid email profile";
export const OIDC_CALLBACK_PATH = "/api/auth/oidc/callback";

type OidcEnv = Pick<
	CloudflareEnv,
	| "APP_URL"
	| "OIDC_ISSUER"
	| "OIDC_CLIENT_ID"
	| "OIDC_CLIENT_SECRET"
	| "OIDC_SCOPES"
	| "OIDC_BUTTON_LABEL"
	| "OIDC_AUTO_PROVISION"
	| "OIDC_DISABLE_PASSWORD_LOGIN"
	| "OIDC_TRUST_MFA"
>;

const flag = (value: string | undefined) => ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Whether `OIDC_ISSUER` is set at all. Everything about the feature is inert when it is not. */
export function isOidcEnabled(env: Partial<OidcEnv>): boolean {
	return !!env.OIDC_ISSUER?.trim();
}

/**
 * The relying-party configuration, or null when OIDC is off (`OIDC_ISSUER` unset).
 * Throws `OidcConfigError` naming the problem (never a secret value) when it is on but incomplete.
 *
 * The issuer is the operator's choice, not a user's: sign-in trusts it to assert verified email
 * addresses (see `docs/sso-oidc.md`). Configure only a provider you control.
 */
export function getOidcConfig(env: Partial<OidcEnv>): OidcConfig | null {
	const issuer = env.OIDC_ISSUER?.trim();
	if (!issuer) return null;
	let issuerUrl: URL;
	try {
		issuerUrl = new URL(issuer);
	} catch {
		throw new OidcConfigError("OIDC_ISSUER is not a valid URL");
	}
	// Plain HTTP only for a provider on this machine (development). Codes and tokens cross this link.
	if (issuerUrl.protocol !== "https:" && !(issuerUrl.protocol === "http:" && LOOPBACK.has(issuerUrl.hostname))) {
		throw new OidcConfigError("OIDC_ISSUER must use https:// (http:// is accepted only for localhost)");
	}
	if (issuerUrl.search || issuerUrl.hash || issuerUrl.username || issuerUrl.password) {
		throw new OidcConfigError("OIDC_ISSUER must not contain a query, fragment or credentials");
	}
	const clientId = env.OIDC_CLIENT_ID?.trim();
	if (!clientId) throw new OidcConfigError("OIDC_CLIENT_ID is required when OIDC_ISSUER is set");
	const clientSecret = env.OIDC_CLIENT_SECRET?.trim();
	if (!clientSecret) throw new OidcConfigError("OIDC_CLIENT_SECRET is required when OIDC_ISSUER is set");
	const appUrl = env.APP_URL?.trim();
	if (!appUrl) throw new OidcConfigError("APP_URL is required when OIDC_ISSUER is set (the redirect URI is built from it)");
	let appOrigin: string;
	try {
		appOrigin = new URL(appUrl).origin;
	} catch {
		throw new OidcConfigError("APP_URL is not a valid URL");
	}
	const requested = (env.OIDC_SCOPES?.trim() || DEFAULT_OIDC_SCOPES).split(/\s+/).filter(Boolean);
	// `openid` is what makes this an OpenID Connect request; `email` carries the claim accounts are matched on.
	const scopes = [...new Set(["openid", ...requested])].join(" ");
	return {
		issuer,
		clientId,
		clientSecret,
		scopes,
		buttonLabel: env.OIDC_BUTTON_LABEL?.trim().slice(0, 60) || null,
		autoProvision: flag(env.OIDC_AUTO_PROVISION),
		disablePasswordLogin: flag(env.OIDC_DISABLE_PASSWORD_LOGIN),
		trustMfa: flag(env.OIDC_TRUST_MFA),
		redirectUri: `${appOrigin}${OIDC_CALLBACK_PATH}`,
		appOrigin,
	};
}

/** Like `getOidcConfig`, but logs a configuration problem and answers null instead of throwing. */
export function readOidcConfig(env: Partial<OidcEnv>): OidcConfig | null {
	try {
		return getOidcConfig(env);
	} catch (error) {
		console.error(`OIDC sign-in is unavailable: ${error instanceof Error ? error.message : "invalid configuration"}`);
		return null;
	}
}

/**
 * `OIDC_DISABLE_PASSWORD_LOGIN` is in force: OIDC is configured and the switch is on. A broken OIDC
 * configuration does not lock password users out, so the switch only applies to a usable one.
 */
export function isPasswordLoginDisabled(env: Partial<OidcEnv>): boolean {
	if (!isOidcEnabled(env) || !flag(env.OIDC_DISABLE_PASSWORD_LOGIN)) return false;
	return readOidcConfig(env) !== null;
}

/** What the sign-in page shows: null when OIDC is off or misconfigured (the page then looks as before). */
export function oidcLoginOptions(env: Partial<OidcEnv>): { label: string | null; passwordDisabled: boolean } | null {
	if (!isOidcEnabled(env)) return null;
	const config = readOidcConfig(env);
	return config ? { label: config.buttonLabel, passwordDisabled: config.disablePasswordLogin } : null;
}
