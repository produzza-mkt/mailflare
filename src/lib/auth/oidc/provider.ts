import type { Jwk, OidcConfig, OidcProviderMetadata } from "./types";

/**
 * Outbound requests to the configured issuer. The issuer is chosen by the operator in the environment,
 * like `AI_BASE_URL`, so it uses the platform `fetch` (as operator-configured agent endpoints do) rather
 * than `publicFetch`: a self-hosted provider often lives on a private address, and the SSRF guard is for
 * URLs other people choose. Redirects are never followed, responses are size-capped and time-limited.
 */
const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 512 * 1024;
const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const JWKS_TTL_MS = 60 * 60 * 1000;

export class OidcProviderError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "OidcProviderError";
	}
}

type Cached<T> = { value: T; expiresAt: number };
const discoveryCache = new Map<string, Cached<OidcProviderMetadata>>();
const jwksCache = new Map<string, Cached<Jwk[]>>();

/** Tests and a configuration change drop what was cached. */
export function clearOidcProviderCache(): void {
	discoveryCache.clear();
	jwksCache.clear();
}

async function readJson(response: Response, what: string): Promise<unknown> {
	const declared = Number(response.headers.get("content-length") ?? "0");
	if (declared > MAX_RESPONSE_BYTES) throw new OidcProviderError(`${what} response is too large`);
	const reader = response.body?.getReader();
	if (!reader) throw new OidcProviderError(`${what} response is empty`);
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_RESPONSE_BYTES) {
			await reader.cancel().catch(() => undefined);
			throw new OidcProviderError(`${what} response is too large`);
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	try {
		return JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		throw new OidcProviderError(`${what} response is not JSON`);
	}
}

export async function providerFetch(url: string, init: RequestInit, what: string): Promise<{ status: number; body: unknown }> {
	let response: Response;
	try {
		response = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
	} catch {
		// The cause can include the URL with a query; it never includes credentials, but keep the log generic.
		throw new OidcProviderError(`${what} request failed`);
	}
	if (response.status >= 300 && response.status < 400) throw new OidcProviderError(`${what} answered with a redirect, which is not followed`);
	return { status: response.status, body: await readJson(response, what) };
}

/** Same scheme rules as the issuer: https, or http only on a loopback host. */
function isAcceptableEndpoint(value: unknown): value is string {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		if (url.username || url.password || url.hash) return false;
		return url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
	} catch {
		return false;
	}
}

const withoutTrailingSlash = (value: string) => value.replace(/\/+$/, "");

/** The discovery document's `/.well-known/openid-configuration` URL (OpenID Connect Discovery 1.0, section 4). */
export function discoveryUrl(issuer: string): string {
	return `${withoutTrailingSlash(issuer)}/.well-known/openid-configuration`;
}

/**
 * Provider metadata, cached per issuer for an hour. The document's `issuer` must be the configured one
 * (a single trailing slash either way is tolerated, since operators often drop Authentik's); ID tokens
 * are then compared against the document's exact value.
 */
export async function getProviderMetadata(config: Pick<OidcConfig, "issuer">, now = Date.now()): Promise<OidcProviderMetadata> {
	const cached = discoveryCache.get(config.issuer);
	if (cached && cached.expiresAt > now) return cached.value;
	const { status, body } = await providerFetch(discoveryUrl(config.issuer), { headers: { Accept: "application/json" } }, "Discovery");
	if (status !== 200 || !body || typeof body !== "object") throw new OidcProviderError(`Discovery returned HTTP ${status}`);
	const document = body as Record<string, unknown>;
	if (typeof document.issuer !== "string" || withoutTrailingSlash(document.issuer) !== withoutTrailingSlash(config.issuer)) {
		throw new OidcProviderError("Discovery issuer does not match OIDC_ISSUER");
	}
	for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
		if (!isAcceptableEndpoint(document[field])) throw new OidcProviderError(`Discovery ${field} is missing or not https`);
	}
	const methods = document.code_challenge_methods_supported;
	// A provider that lists PKCE methods without S256 would ignore or reject our challenge.
	if (Array.isArray(methods) && !methods.includes("S256")) throw new OidcProviderError("The provider does not support PKCE S256");
	const list = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined);
	const metadata: OidcProviderMetadata = {
		issuer: document.issuer,
		authorization_endpoint: document.authorization_endpoint as string,
		token_endpoint: document.token_endpoint as string,
		jwks_uri: document.jwks_uri as string,
		token_endpoint_auth_methods_supported: list(document.token_endpoint_auth_methods_supported),
		code_challenge_methods_supported: list(methods),
		id_token_signing_alg_values_supported: list(document.id_token_signing_alg_values_supported),
		authorization_response_iss_parameter_supported: document.authorization_response_iss_parameter_supported === true,
	};
	discoveryCache.set(config.issuer, { value: metadata, expiresAt: now + DISCOVERY_TTL_MS });
	return metadata;
}

/** The provider's signing keys, cached for an hour; `refresh` refetches (used once for an unknown `kid`). */
export async function getProviderKeys(jwksUri: string, options: { refresh?: boolean; now?: number } = {}): Promise<Jwk[]> {
	const now = options.now ?? Date.now();
	const cached = jwksCache.get(jwksUri);
	if (!options.refresh && cached && cached.expiresAt > now) return cached.value;
	const { status, body } = await providerFetch(jwksUri, { headers: { Accept: "application/json" } }, "JWKS");
	const keys = status === 200 && body && typeof body === "object" ? (body as { keys?: unknown }).keys : undefined;
	if (!Array.isArray(keys)) throw new OidcProviderError(`JWKS returned HTTP ${status} without keys`);
	const value = keys.filter((key): key is Jwk => !!key && typeof key === "object");
	jwksCache.set(jwksUri, { value, expiresAt: now + JWKS_TTL_MS });
	return value;
}

/**
 * Authorization code exchange (RFC 6749 4.1.3) with the PKCE verifier. The client authenticates with
 * HTTP Basic (`client_secret_basic`, the default) unless the provider lists only `client_secret_post`.
 * Returns the raw ID token, and the refresh token when the provider issued one (only with `offline_access`, which
 * the offboarding access check asks for). The access token is not kept.
 */
export async function exchangeCode(
	config: Pick<OidcConfig, "clientId" | "clientSecret" | "redirectUri">,
	metadata: OidcProviderMetadata,
	input: { code: string; verifier: string },
): Promise<{ idToken: string; refreshToken: string | null; refreshExpiresIn: number | null }> {
	const form = new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: config.redirectUri, code_verifier: input.verifier });
	const headers = clientAuthentication(config, metadata, form);
	const { status, body } = await providerFetch(metadata.token_endpoint, { method: "POST", headers, body: form.toString() }, "Token");
	const fields = body && typeof body === "object" ? (body as { id_token?: unknown; refresh_token?: unknown; refresh_expires_in?: unknown }) : {};
	// The provider's error_description is not logged or shown: it can echo request values.
	if (status !== 200) throw new OidcProviderError(`Token endpoint returned HTTP ${status}`);
	if (typeof fields.id_token !== "string" || !fields.id_token) throw new OidcProviderError("Token response has no id_token");
	return { idToken: fields.id_token, ...refreshFields(fields) };
}

/** The refresh token and its lifetime from a token response, when present and plausible. */
function refreshFields(fields: { refresh_token?: unknown; refresh_expires_in?: unknown }): { refreshToken: string | null; refreshExpiresIn: number | null } {
	const refreshToken = typeof fields.refresh_token === "string" && fields.refresh_token.length > 0 && fields.refresh_token.length <= 8192 ? fields.refresh_token : null;
	const expiresIn = fields.refresh_expires_in;
	return { refreshToken, refreshExpiresIn: typeof expiresIn === "number" && Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : null };
}

/**
 * Client authentication at the token endpoint: HTTP Basic (`client_secret_basic`, the default) unless the provider
 * lists only `client_secret_post`. Adds the credentials to `form` in the second case; returns the request headers.
 */
function clientAuthentication(config: Pick<OidcConfig, "clientId" | "clientSecret">, metadata: OidcProviderMetadata, form: URLSearchParams): Record<string, string> {
	const headers: Record<string, string> = { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" };
	const methods = metadata.token_endpoint_auth_methods_supported;
	const usePost = !!methods && !methods.includes("client_secret_basic") && methods.includes("client_secret_post");
	if (usePost) {
		form.set("client_id", config.clientId);
		form.set("client_secret", config.clientSecret);
	} else {
		// RFC 6749 2.3.1: both parts are form-urlencoded before Base64.
		const encode = (value: string) => encodeURIComponent(value).replace(/%20/g, "+");
		headers.Authorization = `Basic ${btoa(`${encode(config.clientId)}:${encode(config.clientSecret)}`)}`;
	}
	return headers;
}

/**
 * What a refresh grant (RFC 6749 section 6) said about an account:
 * - `ok`: the provider still grants access. `refreshToken` is the rotated token, or null when it kept the old one.
 * - `revoked`: HTTP 400 with `error: "invalid_grant"`, the only definitive refusal. It does not say why (Authentik
 *   answers the same for a deactivated or deleted user, an expired, revoked or reused token), so the caller still
 *   weighs it (grace, corroboration, mass-refusal hold).
 * - `misconfigured`: the provider refused the client, not the user (`invalid_client`, `unauthorized_client`,
 *   `invalid_scope`, `unsupported_grant_type`, `invalid_request`, 401, 403). Never a revocation.
 * - `unknown`: anything else (network error, timeout, 429, 5xx, a redirect, a body that is not the expected JSON).
 *   The request may have reached the provider and rotated the token, so the next refusal is ambiguous.
 */
export type RefreshOutcome =
	| { kind: "ok"; refreshToken: string | null; refreshExpiresIn: number | null }
	| { kind: "revoked" }
	| { kind: "misconfigured"; reason: string }
	| { kind: "unknown"; reason: string };

const CLIENT_ERRORS = new Set(["invalid_client", "unauthorized_client", "invalid_scope", "unsupported_grant_type", "invalid_request"]);

export async function refreshGrant(
	config: Pick<OidcConfig, "clientId" | "clientSecret">,
	metadata: OidcProviderMetadata,
	refreshToken: string,
): Promise<RefreshOutcome> {
	const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken });
	const headers = clientAuthentication(config, metadata, form);
	let status: number;
	let body: unknown;
	try {
		({ status, body } = await providerFetch(metadata.token_endpoint, { method: "POST", headers, body: form.toString() }, "Refresh"));
	} catch (error) {
		return { kind: "unknown", reason: error instanceof OidcProviderError ? error.message : "Refresh request failed" };
	}
	const fields = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
	if (status === 200) {
		// A 200 without an access token is not an answer we understand.
		if (!fields || typeof fields.access_token !== "string" || !fields.access_token) return { kind: "unknown", reason: "Refresh answered 200 without an access token" };
		return { kind: "ok", ...refreshFields(fields) };
	}
	const error = typeof fields?.error === "string" ? fields.error : null;
	if (status === 400 && error === "invalid_grant") return { kind: "revoked" };
	if ((status === 400 || status === 401) && error && CLIENT_ERRORS.has(error)) return { kind: "misconfigured", reason: `Refresh refused the client (${error})` };
	if (status === 401 || status === 403) return { kind: "misconfigured", reason: `Refresh answered HTTP ${status}` };
	return { kind: "unknown", reason: `Refresh answered HTTP ${status}${error ? ` (${error.slice(0, 40)})` : ""}` };
}
