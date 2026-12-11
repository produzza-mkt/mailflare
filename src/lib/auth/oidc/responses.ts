import { clearFlowCookie } from "./flow";
import type { OidcErrorCode } from "./types";
import { withQuery } from "./utils";

/**
 * A 303 redirect that sets `cookies`. Same-origin targets are relative paths, so the browser resolves
 * them against the address it actually used (behind a proxy the server's own `request.url` can be the
 * bind address); only the provider's authorization URL is absolute.
 */
export function redirectTo(location: string, cookies: string[] = []): Response {
	const headers = new Headers({ Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" });
	for (const cookie of cookies) headers.append("Set-Cookie", cookie);
	return new Response(null, { status: 303, headers });
}

/** Back to the sign-in page with a stable error code it translates (never provider text). */
export function loginErrorRedirect(code: OidcErrorCode, options: { add?: boolean; cookies?: string[] } = {}): Response {
	return redirectTo(withQuery("/login", { ...(options.add ? { add: "1" } : {}), sso_error: code }), [clearFlowCookie(), ...(options.cookies ?? [])]);
}

/** Back to the page a step-up started on, with an error code for its dialog. */
export function stepUpErrorRedirect(returnTo: string, code: OidcErrorCode, cookies: string[] = []): Response {
	return redirectTo(withQuery(returnTo, { oidc_step_up_error: code }), [clearFlowCookie(), ...cookies]);
}
