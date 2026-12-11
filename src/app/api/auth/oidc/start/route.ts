import { getEnv } from "@/lib/cloudflare";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { isOidcEnabled, readOidcConfig } from "@/lib/auth/oidc/config";
import { OidcFlowError, startOidcFlow } from "@/lib/auth/oidc/flow";
import { loginErrorRedirect, redirectTo } from "@/lib/auth/oidc/responses";
import { safeNextPath } from "@/lib/auth/oidc/utils";

/**
 * Sign in through the configured OpenID Connect provider: redirect to its authorization endpoint
 * (authorization code flow, PKCE S256, state and nonce). `next` is an optional same-origin path;
 * anything else falls back to the inbox. A plain GET so the sign-in button is just a link.
 */
export async function GET(request: Request) {
	const env = getEnv();
	if (!isOidcEnabled(env)) return new Response("Not found", { status: 404 });
	const config = readOidcConfig(env);
	const url = new URL(request.url);
	const add = url.searchParams.get("add") === "1";
	if (!config) return loginErrorRedirect("unavailable", { add });
	if (!(await allowLoginAttempt(env, request))) return loginErrorRedirect("rate_limited", { add });
	try {
		const { authorizationUrl, cookie } = await startOidcFlow(env, config, { mode: "login", next: safeNextPath(url.searchParams.get("next")), add });
		return redirectTo(authorizationUrl, [cookie]);
	} catch (error) {
		if (error instanceof OidcFlowError) return loginErrorRedirect(error.code, { add });
		throw error;
	}
}
