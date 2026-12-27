import { createRemoteJWKSet, jwtVerify } from "jose";
import { type OidcConfig, isAllowedIdpUrl } from "@/lib/auth/oidc/config";

export type OidcFailure = "discovery" | "token_exchange" | "id_token" | "claims";

/** The message is the reason word only: nothing from the IdP, the browser or the config reaches it. */
export class OidcError extends Error {
	readonly reason: OidcFailure;
	constructor(reason: OidcFailure) {
		super(reason);
		this.name = "OidcError";
		this.reason = reason;
	}
}

export type OidcDiscovery = {
	/** The issuer exactly as the provider declares it (a trailing "/" included); ID tokens must carry this value. */
	issuer: string;
	authorizationEndpoint: string;
	tokenEndpoint: string;
	jwks: ReturnType<typeof createRemoteJWKSet>;
};

const DISCOVERY_TTL_MS = 60 * 60 * 1000;
const IDP_TIMEOUT_MS = 10_000;
// "manual" hands a 3xx back instead of following it, and `!response.ok` then refuses it (Workers and Node alike).
const ID_TOKEN_ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const SUB_MAX = 255;

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
	return toBase64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function pkceChallenge(verifier: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return toBase64Url(new Uint8Array(digest));
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

const discoveryCache = new Map<string, { expiresAt: number; value: Promise<OidcDiscovery> }>();

export function resetOidcDiscoveryCache(): void {
	discoveryCache.clear();
}

async function fetchDiscovery(config: OidcConfig): Promise<OidcDiscovery> {
	try {
		const response = await fetch(`${config.issuer}/.well-known/openid-configuration`, {
			redirect: "manual",
			cache: "no-store",
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
		});
		if (!response.ok) throw new OidcError("discovery");
		const document = (await response.json()) as Record<string, unknown> | null;
		if (!document || typeof document !== "object") throw new OidcError("discovery");
		// The configured issuer is kept without a trailing "/"; the document may declare one (Discovery §4.3).
		if (typeof document.issuer !== "string" || document.issuer.replace(/\/+$/, "") !== config.issuer) throw new OidcError("discovery");
		const { authorization_endpoint: authorization, token_endpoint: token, jwks_uri: jwksUri } = document;
		for (const endpoint of [authorization, token, jwksUri]) {
			if (typeof endpoint !== "string" || !isAllowedIdpUrl(endpoint)) throw new OidcError("discovery");
		}
		return {
			issuer: document.issuer,
			authorizationEndpoint: authorization as string,
			tokenEndpoint: token as string,
			jwks: createRemoteJWKSet(new URL(jwksUri as string), { timeoutDuration: IDP_TIMEOUT_MS }),
		};
	} catch (error) {
		throw error instanceof OidcError ? error : new OidcError("discovery");
	}
}

/** Fetched on first use and cached for an hour per issuer; a failure is never cached. */
export function getDiscovery(config: OidcConfig, now = Date.now()): Promise<OidcDiscovery> {
	const cached = discoveryCache.get(config.issuer);
	if (cached && now < cached.expiresAt) return cached.value;
	const value = fetchDiscovery(config);
	const entry = { expiresAt: now + DISCOVERY_TTL_MS, value };
	discoveryCache.set(config.issuer, entry);
	value.catch(() => {
		if (discoveryCache.get(config.issuer) === entry) discoveryCache.delete(config.issuer);
	});
	return value;
}

export function buildAuthorizationUrl(
	discovery: OidcDiscovery,
	config: OidcConfig,
	input: { redirectUri: string; state: string; nonce: string; codeChallenge: string; reauthenticate?: boolean },
): string {
	const url = new URL(discovery.authorizationEndpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", config.clientId);
	url.searchParams.set("redirect_uri", input.redirectUri);
	url.searchParams.set("scope", "openid");
	url.searchParams.set("state", input.state);
	url.searchParams.set("nonce", input.nonce);
	url.searchParams.set("code_challenge", input.codeChallenge);
	url.searchParams.set("code_challenge_method", "S256");
	if (input.reauthenticate) {
		// A request the provider may ignore: the caller must check `auth_time` in the answer.
		url.searchParams.set("prompt", "login");
		url.searchParams.set("max_age", "0");
	}
	return url.toString();
}

function formEncode(value: string): string {
	return new URLSearchParams({ v: value }).toString().slice(2);
}

export async function exchangeCode(
	discovery: OidcDiscovery,
	config: OidcConfig,
	input: { code: string; redirectUri: string; codeVerifier: string },
): Promise<{ idToken: string }> {
	try {
		const response = await fetch(discovery.tokenEndpoint, {
			method: "POST",
			redirect: "manual",
			cache: "no-store",
			headers: {
				Accept: "application/json",
				"Content-Type": "application/x-www-form-urlencoded",
				Authorization: `Basic ${btoa(`${formEncode(config.clientId)}:${formEncode(config.clientSecret)}`)}`,
			},
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code: input.code,
				redirect_uri: input.redirectUri,
				code_verifier: input.codeVerifier,
			}),
			signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
		});
		if (!response.ok) throw new OidcError("token_exchange");
		const body = (await response.json()) as { id_token?: unknown } | null;
		if (!body || typeof body.id_token !== "string" || !body.id_token) throw new OidcError("token_exchange");
		return { idToken: body.id_token };
	} catch (error) {
		throw error instanceof OidcError ? error : new OidcError("token_exchange");
	}
}

export async function verifyIdToken(
	discovery: OidcDiscovery,
	config: OidcConfig,
	idToken: string,
	nonceHash: string,
): Promise<{ issuer: string; subject: string; authTime?: number }> {
	let payload;
	try {
		({ payload } = await jwtVerify(idToken, discovery.jwks, {
			issuer: discovery.issuer,
			audience: config.clientId,
			algorithms: ID_TOKEN_ALGORITHMS,
			clockTolerance: 30,
			requiredClaims: ["exp", "iat", "sub", "nonce"],
		}));
	} catch {
		throw new OidcError("id_token");
	}
	const subject = payload.sub;
	if (typeof subject !== "string" || subject.length === 0 || subject.length > SUB_MAX) throw new OidcError("id_token");
	const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
	if (payload.azp === undefined ? audiences.length > 1 : payload.azp !== config.clientId) throw new OidcError("claims");
	if (typeof payload.nonce !== "string" || !constantTimeEqual(await sha256Hex(payload.nonce), nonceHash)) throw new OidcError("claims");
	for (const [name, expected] of Object.entries(config.requiredClaims)) {
		if (!Object.hasOwn(payload, name) || payload[name] !== expected) throw new OidcError("claims");
	}
	return { issuer: config.issuer, subject, ...(typeof payload.auth_time === "number" ? { authTime: payload.auth_time } : {}) };
}
