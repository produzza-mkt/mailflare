import { CLOCK_SKEW_SECONDS, IdTokenError, verifySignedJwt } from "./id-token";
import type { Jwk } from "./types";

/**
 * Fork: OpenID Connect Back-Channel Logout 1.0, section 2.6: validation of a logout token. Same signature rules as ID
 * tokens (asymmetric algorithms only, so Authentik without a signing key, which signs with HS256 and the client secret,
 * is refused; no encrypted tokens), then the logout-specific claims. Replay protection (`jti`) is the caller's, since
 * it needs storage.
 */

export const BACKCHANNEL_LOGOUT_EVENT = "http://schemas.openid.net/event/backchannel-logout";
/** A logout token older than this is refused (and its `jti` need not be remembered longer). */
export const LOGOUT_TOKEN_MAX_AGE_SECONDS = 10 * 60;

export class LogoutTokenError extends Error {
	constructor(readonly reason: string) {
		super(`Logout token rejected: ${reason}`);
		this.name = "LogoutTokenError";
	}
}

export type LogoutTokenClaims = { iss: string; jti: string; iat: number; sub?: string; sid?: string };

export type LogoutTokenExpectations = {
	/** The discovery document's `issuer`, compared exactly. */
	issuer: string;
	clientId: string;
	/** Unix seconds. */
	now?: number;
	getKeys: (refresh: boolean) => Promise<Jwk[]>;
};

const TYPES = new Set(["logout+jwt", "application/logout+jwt", "jwt"]);
const nonEmpty = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

export async function validateLogoutToken(token: string, expected: LogoutTokenExpectations): Promise<LogoutTokenClaims> {
	const now = expected.now ?? Math.floor(Date.now() / 1000);
	let verified: Awaited<ReturnType<typeof verifySignedJwt>>;
	try {
		verified = await verifySignedJwt(token, expected.getKeys);
	} catch (error) {
		if (error instanceof IdTokenError) throw new LogoutTokenError(error.reason);
		throw error;
	}
	const { header, claims } = verified;
	// The spec recommends `logout+jwt`; an ID token (typ JWT or none) also passes this, but fails the claims below.
	if (header.typ !== undefined && (typeof header.typ !== "string" || !TYPES.has(header.typ.toLowerCase()))) throw new LogoutTokenError("wrong typ");
	if (claims.iss !== expected.issuer) throw new LogoutTokenError("wrong issuer");
	const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!audiences.every((value) => typeof value === "string") || !audiences.includes(expected.clientId)) throw new LogoutTokenError("wrong audience");
	if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) throw new LogoutTokenError("missing iat");
	if (claims.iat - CLOCK_SKEW_SECONDS > now) throw new LogoutTokenError("issued in the future");
	if (now - claims.iat > LOGOUT_TOKEN_MAX_AGE_SECONDS + CLOCK_SKEW_SECONDS) throw new LogoutTokenError("too old");
	if (claims.exp !== undefined && (typeof claims.exp !== "number" || claims.exp + CLOCK_SKEW_SECONDS <= now)) throw new LogoutTokenError("expired");
	if (!nonEmpty(claims.jti, 256)) throw new LogoutTokenError("missing jti");
	const events = claims.events;
	if (!events || typeof events !== "object" || Array.isArray(events)) throw new LogoutTokenError("missing events");
	const event = (events as Record<string, unknown>)[BACKCHANNEL_LOGOUT_EVENT];
	if (!event || typeof event !== "object" || Array.isArray(event)) throw new LogoutTokenError("missing logout event");
	// A nonce would make it an ID token: refusing it keeps ID tokens from being replayed here.
	if (claims.nonce !== undefined) throw new LogoutTokenError("has nonce");
	const sub = claims.sub === undefined ? undefined : claims.sub;
	const sid = claims.sid === undefined ? undefined : claims.sid;
	if (sub !== undefined && !nonEmpty(sub, 255)) throw new LogoutTokenError("malformed sub");
	if (sid !== undefined && !nonEmpty(sid, 255)) throw new LogoutTokenError("malformed sid");
	if (sub === undefined && sid === undefined) throw new LogoutTokenError("neither sub nor sid");
	return { iss: claims.iss as string, jti: claims.jti, iat: claims.iat, ...(sub ? { sub } : {}), ...(sid ? { sid } : {}) };
}
