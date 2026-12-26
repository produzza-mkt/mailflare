import { setClientSessionToken } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";

/** Chromium's install offer. It is not in the DOM typings. */
export type InstallPromptEvent = Event & { prompt: () => Promise<unknown>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

export function isAppleMobile(nav: { userAgent: string; maxTouchPoints: number } = navigator): boolean {
	// iPadOS calls itself a Mac; only the touch screen tells it apart.
	return /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

export function isInstalled(): boolean {
	return window.matchMedia("(display-mode: standalone)").matches;
}

/** `confirm` spends the code and signs this browser in; without it the answer only names the account. */
export async function redeemPhoneLink(token: string, confirm: boolean): Promise<{ email?: string }> {
	const res = await fetch("/api/auth/phone-link/redeem", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ token, confirm }),
	});
	const data = (await res.json().catch(() => ({}))) as { email?: string; token?: string; error?: string; code?: string };
	if (!res.ok) throw requestError(data, "Sign-in failed");
	// The stored token wins over the cookie, so another account already on this phone would stay in charge without this.
	if (data.token) setClientSessionToken(data.token);
	return data;
}
