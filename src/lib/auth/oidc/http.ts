import { getPublicOrigin } from "@/lib/auth/webauthn/config";

export const LOGIN_FAILED = "/login?error=oidc";
export const LINK_FAILED = "/settings/security?oidc=error";
export const LINK_DONE = "/settings/security?oidc=linked";

export function notFound(): Response {
	return new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}

/** A plain `Response`, so routes need no `NextResponse`. */
export function redirectResponse(location: string, headers = new Headers()): Response {
	headers.set("Location", location);
	headers.set("Cache-Control", "no-store");
	return new Response(null, { status: 302, headers });
}

export function callbackUrl(env: CloudflareEnv, request: Request): string {
	return `${getPublicOrigin(env, request)}/api/auth/oidc/callback`;
}

export function appRedirect(env: CloudflareEnv, request: Request, path: string, headers?: Headers): Response {
	return redirectResponse(`${getPublicOrigin(env, request)}${path}`, headers);
}
