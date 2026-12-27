/** What a setup link carries: "oss_" and a URL-safe id, within the 8 to 200 characters the route accepts. */
export const SETUP_TOKEN_PATTERN = /^oss_[A-Za-z0-9_-]{8,190}$/;

export async function startSsoSetup(token: string): Promise<{ ok: true; url: string } | { ok: false; invalid: boolean }> {
	try {
		const res = await fetch("/api/auth/oidc/setup/start", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token }),
		});
		const data = (await res.json().catch(() => ({}))) as { url?: unknown };
		if (res.ok && typeof data.url === "string") return { ok: true, url: data.url };
		return { ok: false, invalid: res.status === 410 };
	} catch {
		return { ok: false, invalid: false };
	}
}
