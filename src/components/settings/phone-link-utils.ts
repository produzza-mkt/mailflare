import { authFetch } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";

/** `stepUpToken` comes from the confirmation dialog; a 401 here means that proof was refused, not that the session ended. */
export async function createPhoneLink(stepUpToken: string): Promise<string> {
	const res = await authFetch("/api/auth/phone-link", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ stepUpToken }),
	});
	const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string; code?: string };
	if (!res.ok || !data.url) throw requestError(data, "Could not create the code");
	return data.url;
}

export async function endOtherSessions(): Promise<void> {
	const res = await authFetch("/api/auth/phone-link", { method: "DELETE" });
	if (!res.ok) throw new Error("Could not sign out the other devices");
}
