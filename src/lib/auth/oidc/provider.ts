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
 * Returns the raw ID token; access and refresh tokens are not kept.
 */
export async function exchangeCode(
	config: Pick<OidcConfig, "clientId" | "clientSecret" | "redirectUri">,
	metadata: OidcProviderMetadata,
	input: { code: string; verifier: string },
): Promise<string> {
	const form = new URLSearchParams({ grant_type: "authorization_code", code: input.code, redirect_uri: config.redirectUri, code_verifier: input.verifier });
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
	const { status, body } = await providerFetch(metadata.token_endpoint, { method: "POST", headers, body: form.toString() }, "Token");
	const idToken = body && typeof body === "object" ? (body as { id_token?: unknown }).id_token : undefined;
	// The provider's error_description is not logged or shown: it can echo request values.
	if (status !== 200) throw new OidcProviderError(`Token endpoint returned HTTP ${status}`);
	if (typeof idToken !== "string" || !idToken) throw new OidcProviderError("Token response has no id_token");
	return idToken;
}
