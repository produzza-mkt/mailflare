import { getServerSecret } from "@/lib/security/server-secret";
import { IdTokenError, validateIdToken } from "./id-token";
import { exchangeCode, getProviderKeys, getProviderMetadata, OidcProviderError } from "./provider";
import type { IdTokenClaims, OidcConfig, OidcErrorCode, OidcFlowState, OidcProviderMetadata, OidcResult, OidcStepUpBinding } from "./types";
import { pkceChallenge, randomToken, readRequestCookie, serializeCookie, signValue, verifyValue } from "./utils";

/**
 * Flow state between `/api/auth/oidc/start` (or the step-up start) and the callback lives in one
 * signed cookie, not the database: state, nonce, PKCE verifier, where to return, and for a step-up
 * the session and security version it is bound to. It is httpOnly, SameSite=Lax (the provider's
 * redirect back is a top-level GET, which Lax cookies accompany), Secure, and lives ten minutes. One
 * flow per browser at a time: a second start replaces it.
 *
 * Fork (rc2 L5, B7): both cookies carry the `__Host-` prefix (Secure, Path=/, no Domain), so a site on a
 * sibling subdomain cannot plant a validly signed flow of its own and sign the victim into its account
 * (login CSRF). The old unprefixed names (`ep_oidc_flow`, `ep_oidc_result`, Path=/api/auth/oidc) are
 * never read: a flow in progress across the upgrade ends as "expired" and the person starts again; the
 * old cookies expire on their own (ten and five minutes).
 *
 * Integrity comes from an HMAC keyed by the installation's signing secret (`getServerSecret`, the
 * same secret calendar confirmations and undo tokens use), so no new secret has to be configured.
 */
export const FLOW_COOKIE = "__Host-ep_oidc_flow";
export const RESULT_COOKIE = "__Host-ep_oidc_result";
export const OIDC_COOKIE_PATH = "/";
const FLOW_SECONDS = 10 * 60;
const RESULT_SECONDS = 5 * 60;

export class OidcFlowError extends Error {
	constructor(readonly code: OidcErrorCode, detail?: string) {
		super(detail ?? code);
		this.name = "OidcFlowError";
	}
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

export async function startOidcFlow(
	env: CloudflareEnv,
	config: OidcConfig,
	input: { mode: "login"; next: string; add?: boolean } | { mode: "step_up"; next: string; stepUp: OidcStepUpBinding; loginHint?: string },
): Promise<{ authorizationUrl: string; cookie: string }> {
	let metadata;
	try {
		metadata = await getProviderMetadata(config);
	} catch (error) {
		console.error(`OIDC discovery failed: ${error instanceof Error ? error.message : "unknown error"}`);
		throw new OidcFlowError("unavailable");
	}
	const iat = nowSeconds();
	const flow: OidcFlowState = {
		v: 1,
		mode: input.mode,
		state: randomToken(),
		nonce: randomToken(),
		verifier: randomToken(48),
		next: input.next,
		iat,
		exp: iat + FLOW_SECONDS,
		...(input.mode === "login" && input.add ? { add: true } : {}),
		...(input.mode === "step_up" ? { stepUp: input.stepUp } : {}),
	};
	const url = new URL(metadata.authorization_endpoint);
	url.searchParams.set("response_type", "code");
	url.searchParams.set("client_id", config.clientId);
	url.searchParams.set("redirect_uri", config.redirectUri);
	url.searchParams.set("scope", config.scopes);
	url.searchParams.set("state", flow.state);
	url.searchParams.set("nonce", flow.nonce);
	url.searchParams.set("code_challenge", await pkceChallenge(flow.verifier));
	url.searchParams.set("code_challenge_method", "S256");
	if (input.mode === "step_up") {
		// Re-authentication: the provider must ask again, and the callback checks `auth_time` to be sure it did.
		url.searchParams.set("prompt", "login");
		url.searchParams.set("max_age", "0");
		if (input.loginHint) url.searchParams.set("login_hint", input.loginHint);
	}
	const signed = await signValue(await getServerSecret(env), "flow", flow);
	return { authorizationUrl: url.toString(), cookie: serializeCookie(FLOW_COOKIE, signed, { path: OIDC_COOKIE_PATH, maxAge: FLOW_SECONDS }) };
}

/** The flow cookie of this request, or null when it is missing, tampered with or older than ten minutes. */
export async function readOidcFlow(env: CloudflareEnv, request: Request): Promise<OidcFlowState | null> {
	const flow = await verifyValue<OidcFlowState>(await getServerSecret(env), "flow", readRequestCookie(request, FLOW_COOKIE));
	return flow?.v === 1 ? flow : null;
}

export const clearFlowCookie = () => serializeCookie(FLOW_COOKIE, "", { path: OIDC_COOKIE_PATH, maxAge: 0 });
export const clearResultCookie = () => serializeCookie(RESULT_COOKIE, "", { path: OIDC_COOKIE_PATH, maxAge: 0 });

function sameString(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
	return diff === 0;
}

/**
 * Finish the authorization response: CSRF check through `state`, code exchange with the PKCE verifier,
 * and full ID token validation. Throws `OidcFlowError` with a stable code; nothing secret is logged.
 */
export async function finishOidcFlow(config: OidcConfig, flow: OidcFlowState, params: URLSearchParams): Promise<OidcFlowTokens> {
	const providerError = params.get("error");
	const state = params.get("state");
	if (!state || !sameString(state, flow.state)) throw new OidcFlowError("invalid", "state mismatch");
	// Fork (rc2 L5, B11): RFC 9207. When the response names its issuer (on success and on error), it must be
	// exactly the discovered issuer, the same value the ID token's `iss` is held to. Absent is accepted only from a
	// provider whose discovery does not announce `authorization_response_iss_parameter_supported: true` (rc2 F1).
	let discovered: OidcProviderMetadata;
	try {
		discovered = await getProviderMetadata(config);
	} catch (error) {
		console.warn(`OIDC sign-in refused: ${error instanceof Error ? error.message : "discovery failed"}`);
		throw new OidcFlowError("unavailable", "discovery failed");
	}
	const responseIssuer = params.get("iss");
	if (responseIssuer !== null) {
		if (params.getAll("iss").length !== 1 || !sameString(responseIssuer, discovered.issuer)) throw new OidcFlowError("invalid", "issuer mismatch");
	} else if (discovered.authorization_response_iss_parameter_supported) {
		throw new OidcFlowError("invalid", "issuer missing");
	}
	if (providerError) {
		// Only the error code is kept; `error_description` is provider text and is never echoed.
		const cancelled = ["access_denied", "login_required", "interaction_required", "consent_required", "account_selection_required"].includes(providerError);
		throw new OidcFlowError(cancelled ? "cancelled" : "invalid", `provider error ${providerError.slice(0, 40)}`);
	}
	const code = params.get("code");
	if (!code || code.length > 4096) throw new OidcFlowError("invalid", "missing code");
	try {
		const metadata = await getProviderMetadata(config);
		const { idToken, refreshToken, refreshExpiresIn } = await exchangeCode(config, metadata, { code, verifier: flow.verifier });
		const claims = await validateIdToken(idToken, {
			issuer: metadata.issuer,
			clientId: config.clientId,
			nonce: flow.nonce,
			authenticatedAfter: flow.mode === "step_up" ? flow.iat : undefined,
			getKeys: (refresh) => getProviderKeys(metadata.jwks_uri, { refresh }),
		});
		return { claims, refreshToken, refreshExpiresIn };
	} catch (error) {
		if (error instanceof IdTokenError || error instanceof OidcProviderError) {
			console.warn(`OIDC sign-in refused: ${error.message}`);
			throw new OidcFlowError(error instanceof OidcProviderError ? "unavailable" : "invalid", error.message);
		}
		throw error;
	}
}

/** A finished flow: the validated ID token's claims, and the refresh token when the provider issued one. */
export type OidcFlowTokens = { claims: IdTokenClaims; refreshToken: string | null; refreshExpiresIn: number | null };

type ResultInput = OidcResult extends infer R ? (R extends OidcResult ? Omit<R, "v" | "exp"> : never) : never;

export async function resultCookie(env: CloudflareEnv, result: ResultInput): Promise<string> {
	const value = { ...result, v: 1, exp: nowSeconds() + RESULT_SECONDS } as OidcResult;
	return serializeCookie(RESULT_COOKIE, await signValue(await getServerSecret(env), "result", value), { path: OIDC_COOKIE_PATH, maxAge: RESULT_SECONDS });
}

export async function readOidcResult(env: CloudflareEnv, request: Request): Promise<OidcResult | null> {
	const result = await verifyValue<OidcResult>(await getServerSecret(env), "result", readRequestCookie(request, RESULT_COOKIE));
	return result?.v === 1 ? result : null;
}
