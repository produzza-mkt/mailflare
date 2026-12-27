import { authFetch } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";

/**
 * Starts linking the identity provider and returns the URL to send the browser to.
 * The one-time step-up token travels in the JSON body, never in a URL.
 */
export async function startOidcLink(stepUpToken: string): Promise<string> {
	const res = await authFetch("/api/auth/oidc/start", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ purpose: "link", stepUpToken }),
	});
	const data = (await res.json()) as { url?: unknown; error?: unknown; code?: unknown };
	if (!res.ok) throw requestError(data, "Could not start linking");
	if (typeof data.url !== "string") throw requestError({}, "Could not start linking");
	let target: URL;
	try {
		target = new URL(data.url);
	} catch {
		throw requestError({}, "Could not start linking");
	}
	if (target.protocol !== "https:" && target.protocol !== "http:") throw requestError({}, "Could not start linking");
	return data.url;
}

export async function unlinkOidc(stepUpToken: string): Promise<void> {
	const res = await authFetch("/api/settings/oidc", {
		method: "DELETE",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ stepUpToken }),
	});
	if (!res.ok) throw requestError(await res.json(), "Could not unlink");
}
