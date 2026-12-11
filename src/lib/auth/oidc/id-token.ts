import type { IdTokenClaims, Jwk } from "./types";
import { base64UrlDecode, base64UrlDecodeText } from "./utils";

/** Allowed ID token algorithms. `none` and HMAC (`HS*`, keyed with the client secret) are refused. */
const ALGORITHMS = {
	RS256: { kty: "RSA", importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verifyParams: { name: "RSASSA-PKCS1-v1_5" } },
	RS384: { kty: "RSA", importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verifyParams: { name: "RSASSA-PKCS1-v1_5" } },
	RS512: { kty: "RSA", importParams: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verifyParams: { name: "RSASSA-PKCS1-v1_5" } },
	PS256: { kty: "RSA", importParams: { name: "RSA-PSS", hash: "SHA-256" }, verifyParams: { name: "RSA-PSS", saltLength: 32 } },
	ES256: { kty: "EC", crv: "P-256", importParams: { name: "ECDSA", namedCurve: "P-256" }, verifyParams: { name: "ECDSA", hash: "SHA-256" } },
	ES384: { kty: "EC", crv: "P-384", importParams: { name: "ECDSA", namedCurve: "P-384" }, verifyParams: { name: "ECDSA", hash: "SHA-384" } },
} as const;

type Algorithm = keyof typeof ALGORITHMS;

/** Why an ID token was rejected. Logged as the code only; the token itself is never logged. */
export class IdTokenError extends Error {
	constructor(readonly reason: string) {
		super(`ID token rejected: ${reason}`);
		this.name = "IdTokenError";
	}
}

/** Allowed clock difference between this server and the provider, in seconds. */
export const CLOCK_SKEW_SECONDS = 60;

export type IdTokenExpectations = {
	/** The discovery document's `issuer`, compared exactly. */
	issuer: string;
	clientId: string;
	nonce: string;
	/** Unix seconds. */
	now?: number;
	/** Step-up: `auth_time` must be present and at or after this time (minus skew). */
	authenticatedAfter?: number;
	/** Resolve the provider keys; called again with `refresh` once when no key matches the `kid`. */
	getKeys: (refresh: boolean) => Promise<Jwk[]>;
};

function parseJson(part: string, what: string): Record<string, unknown> {
	try {
		const value = JSON.parse(base64UrlDecodeText(part)) as unknown;
		if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
		return value as Record<string, unknown>;
	} catch {
		throw new IdTokenError(`malformed ${what}`);
	}
}

function matchingKeys(keys: Jwk[], alg: Algorithm, kid: string | undefined): Jwk[] {
	const spec = ALGORITHMS[alg];
	return keys.filter((key) => {
		if (key.kty !== spec.kty) return false;
		if ("crv" in spec && key.crv !== spec.crv) return false;
		if (key.use && key.use !== "sig") return false;
		if (key.alg && key.alg !== alg) return false;
		return kid === undefined ? true : key.kid === kid;
	});
}

async function importKey(key: Jwk, alg: Algorithm): Promise<CryptoKey> {
	const spec = ALGORITHMS[alg];
	// Only the key material: stray members (`alg`, `key_ops`, `ext`) can make importKey throw.
	const jwk: JsonWebKey = spec.kty === "RSA" ? { kty: "RSA", n: key.n, e: key.e } : { kty: "EC", crv: key.crv, x: key.x, y: key.y };
	return crypto.subtle.importKey("jwk", jwk, spec.importParams, false, ["verify"]);
}

async function verifySignature(key: Jwk, alg: Algorithm, signingInput: string, signature: Uint8Array): Promise<boolean> {
	try {
		const cryptoKey = await importKey(key, alg);
		return await crypto.subtle.verify(ALGORITHMS[alg].verifyParams, cryptoKey, signature as BufferSource, new TextEncoder().encode(signingInput));
	} catch {
		return false;
	}
}

/**
 * The signature check shared by ID tokens and back-channel logout tokens: a compact JWS (three parts; an encrypted
 * five-part JWE is refused) with an asymmetric algorithm, verified against the provider's keys, honouring `kid` and
 * refetching the key set once for an unknown one. Returns the decoded header and payload; claims are not checked.
 */
export async function verifySignedJwt(
	token: string,
	getKeys: (refresh: boolean) => Promise<Jwk[]>,
): Promise<{ header: Record<string, unknown>; claims: Record<string, unknown> }> {
	if (typeof token !== "string" || token.length > 16 * 1024) throw new IdTokenError("too large");
	const parts = token.split(".");
	// Five parts would be an encrypted token (JWE), which this relying party does not request.
	if (parts.length !== 3) throw new IdTokenError("not a signed JWT");
	const [headerPart, payloadPart, signaturePart] = parts;
	const header = parseJson(headerPart, "header");
	const alg = header.alg;
	if (typeof alg !== "string" || !(alg in ALGORITHMS)) throw new IdTokenError("unsupported algorithm");
	if (header.crit !== undefined) throw new IdTokenError("unsupported critical header");
	const kid = typeof header.kid === "string" ? header.kid : undefined;
	let signature: Uint8Array;
	try {
		signature = base64UrlDecode(signaturePart);
	} catch {
		throw new IdTokenError("malformed signature");
	}
	const signingInput = `${headerPart}.${payloadPart}`;
	let candidates = matchingKeys(await getKeys(false), alg as Algorithm, kid);
	// Key rotation: a kid we have not seen yet means our cached set is stale. Refetch once, never more.
	if (candidates.length === 0 && kid !== undefined) candidates = matchingKeys(await getKeys(true), alg as Algorithm, kid);
	if (candidates.length === 0) throw new IdTokenError("no matching key");
	let verified = false;
	for (const key of candidates) {
		if (await verifySignature(key, alg as Algorithm, signingInput, signature)) {
			verified = true;
			break;
		}
	}
	if (!verified) throw new IdTokenError("bad signature");
	return { header, claims: parseJson(payloadPart, "payload") };
}

/**
 * Full ID token validation (OpenID Connect Core 3.1.3.7): signature against the provider's JWKS
 * (asymmetric algorithms only, honouring `kid`, refetching the key set once for an unknown one),
 * `iss` exact match, `aud` contains the client id, `azp` when there are several audiences, `exp`
 * and `iat` within the allowed skew, the flow's `nonce`, and for a step-up a fresh `auth_time`.
 */
export async function validateIdToken(token: string, expected: IdTokenExpectations): Promise<IdTokenClaims> {
	const now = expected.now ?? Math.floor(Date.now() / 1000);
	const claims = (await verifySignedJwt(token, expected.getKeys)).claims as IdTokenClaims;
	if (claims.iss !== expected.issuer) throw new IdTokenError("wrong issuer");
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!audiences.every((value) => typeof value === "string") || !audiences.includes(expected.clientId)) throw new IdTokenError("wrong audience");
	if (audiences.length > 1 && claims.azp === undefined) throw new IdTokenError("missing azp");
	if (claims.azp !== undefined && claims.azp !== expected.clientId) throw new IdTokenError("wrong azp");
	if (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= now) throw new IdTokenError("expired");
	if (typeof claims.iat !== "number" || claims.iat - CLOCK_SKEW_SECONDS > now) throw new IdTokenError("issued in the future");
	if (typeof claims.nonce !== "string" || claims.nonce !== expected.nonce) throw new IdTokenError("wrong nonce");
	if (typeof claims.sub !== "string" || !claims.sub) throw new IdTokenError("missing sub");
	if (expected.authenticatedAfter !== undefined) {
		const authTime = claims.auth_time;
		if (typeof authTime !== "number") throw new IdTokenError("missing auth_time");
		if (authTime + CLOCK_SKEW_SECONDS < expected.authenticatedAfter || authTime - CLOCK_SKEW_SECONDS > now) throw new IdTokenError("stale auth_time");
	}
	return claims;
}
