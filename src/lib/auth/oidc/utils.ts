/** Pure helpers for the OIDC relying party: encoding, signed cookie values, PKCE and safe return paths. */

const encoder = new TextEncoder();

export function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 8192) binary += String.fromCharCode(...bytes.subarray(index, index + 8192));
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array {
	if (!/^[A-Za-z0-9_-]*$/.test(value)) throw new TypeError("Invalid base64url");
	const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
	return Uint8Array.from(atob(padded), (char) => char.charCodeAt(0));
}

export function base64UrlEncodeText(value: string): string {
	return base64UrlEncode(encoder.encode(value));
}

export function base64UrlDecodeText(value: string): string {
	return new TextDecoder().decode(base64UrlDecode(value));
}

/** A random URL-safe string with `bytes` bytes of entropy. */
export function randomToken(bytes = 32): string {
	return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(code_verifier))). */
export async function pkceChallenge(verifier: string): Promise<string> {
	return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier))));
}

function constantTimeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
	return diff === 0;
}

async function hmac(secret: string, purpose: string, payload: string): Promise<string> {
	// The purpose is part of the key, so a value signed for one cookie never verifies as another.
	const key = await crypto.subtle.importKey("raw", encoder.encode(`mailflare-oidc\n${purpose}\n${secret}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	return base64UrlEncode(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload))));
}

/** `<base64url(JSON)>.<HMAC-SHA256>`: integrity-protected, not encrypted (the cookie is httpOnly). */
export async function signValue(secret: string, purpose: string, value: { exp: number }): Promise<string> {
	const payload = base64UrlEncodeText(JSON.stringify(value));
	return `${payload}.${await hmac(secret, purpose, payload)}`;
}

/** The signed value, or null when it is missing, tampered with, signed for another purpose or expired. */
export async function verifyValue<T extends { exp: number }>(secret: string, purpose: string, token: string | undefined | null, nowSeconds = Math.floor(Date.now() / 1000)): Promise<T | null> {
	if (!token || token.length > 8192) return null;
	const [payload, signature, extra] = token.split(".");
	if (!payload || !signature || extra !== undefined) return null;
	if (!constantTimeEqual(await hmac(secret, purpose, payload), signature)) return null;
	try {
		const value = JSON.parse(base64UrlDecodeText(payload)) as T;
		if (!value || typeof value !== "object" || typeof value.exp !== "number" || value.exp <= nowSeconds) return null;
		return value;
	} catch {
		return null;
	}
}

/**
 * A same-origin path to continue at, or `fallback`. Only `/`-rooted paths are kept: no scheme,
 * no `//host` or `/\host` (browsers read both as another origin), no control characters, and
 * never back into the auth API.
 */
export function safeNextPath(value: unknown, fallback = "/inbox"): string {
	if (typeof value !== "string") return fallback;
	const next = value.trim();
	if (!next || next.length > 512 || !next.startsWith("/") || next.startsWith("//") || next.startsWith("/\\")) return fallback;
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u001f\u007f\\]/.test(next)) return fallback;
	let parsed: URL;
	try {
		parsed = new URL(next, "https://mailflare.invalid");
	} catch {
		return fallback;
	}
	if (parsed.origin !== "https://mailflare.invalid") return fallback;
	if (parsed.pathname.startsWith("/api/") || parsed.pathname === "/login" || parsed.pathname.startsWith("/login/")) return fallback;
	return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** A cookie value from the request's `Cookie` header. */
export function readRequestCookie(request: Request, name: string): string | undefined {
	for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) {
			try {
				return decodeURIComponent(part.slice(index + 1).trim());
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

/**
 * A `Set-Cookie` value: httpOnly, SameSite=Lax and always Secure. Fork (rc2 L5, B7): the OIDC cookies use the
 * `__Host-` prefix, which a browser only accepts with Secure, Path=/ and no Domain, in development too
 * (browsers treat http://localhost as a secure context).
 */
export function serializeCookie(name: string, value: string, options: { path: string; maxAge: number }): string {
	return `${name}=${encodeURIComponent(value)}; Path=${options.path}; Max-Age=${options.maxAge}; HttpOnly; SameSite=Lax; Secure`;
}

/** Add `params` to a same-origin path, keeping what it already has. */
export function withQuery(path: string, params: Record<string, string>): string {
	const url = new URL(path, "https://mailflare.invalid");
	for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
	return `${url.pathname}${url.search}${url.hash}`;
}

/** Normalised email for matching: trimmed and lowercased, or null when it is not a plausible address. */
export function normalizeClaimEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const email = value.trim().toLowerCase();
	if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
	return email;
}

/** `email_verified` must be the JSON boolean true (OpenID Connect Core 5.1); a string or a missing claim is not. */
export function isEmailVerified(value: unknown): boolean {
	return value === true;
}

/** A display name from the usual claims, bounded like the account name field. */
export function displayNameFromClaims(claims: { name?: unknown; given_name?: unknown; family_name?: unknown; preferred_username?: unknown }, fallback: string): string {
	const pick = (value: unknown) => (typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "");
	const full = pick(claims.name) || [pick(claims.given_name), pick(claims.family_name)].filter(Boolean).join(" ") || pick(claims.preferred_username);
	return (full || fallback).slice(0, 100);
}
