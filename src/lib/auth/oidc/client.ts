import { authFetch } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";
import type { TranslationKey } from "@/lib/i18n/types";
import type { OidcStepUpAvailability, SsoHandoverResponse } from "./client-types";

/** Translation keys for the callback's `sso_error` / `oidc_step_up_error` codes; unknown codes get the generic one. */
const ERROR_KEYS: Record<string, TranslationKey> = {
	unavailable: "sso.error.unavailable",
	sso_unavailable: "sso.error.unavailable",
	cancelled: "sso.error.cancelled",
	expired: "sso.error.expired",
	invalid: "sso.error.invalid",
	email_unverified: "sso.error.emailUnverified",
	no_account: "sso.error.noAccount",
	account_disabled: "authError.accountDisabled",
	provision_failed: "sso.error.provisionFailed",
	provision_domain: "sso.error.provisionDomain",
	provision_seats: "sso.error.provisionSeats",
	second_factor_unavailable: "sso.error.secondFactorUnavailable",
	rate_limited: "authError.rateLimited",
	wrong_account: "sso.error.wrongAccount",
	session_changed: "sso.error.sessionChanged",
	admin_link_required: "sso.error.adminLinkRequired",
	link_required: "sso.error.linkRequired",
};

export function ssoErrorKey(code: string | null | undefined): TranslationKey {
	return (code && ERROR_KEYS[code]) || "sso.error.invalid";
}

/** The sign-in's start URL: a plain link, so the browser navigates to the provider. */
export function ssoStartUrl(options: { next?: string | null; adding?: boolean } = {}): string {
	const params = new URLSearchParams();
	if (options.next) params.set("next", options.next);
	if (options.adding) params.set("add", "1");
	const query = params.toString();
	return `/api/auth/oidc/start${query ? `?${query}` : ""}`;
}

/** Claim what the callback left for this page (a session token, a pending second step or a password confirmation). */
export async function claimSsoLogin(): Promise<{ ok: boolean; data: SsoHandoverResponse }> {
	const res = await fetch("/api/auth/oidc/handover", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		signal: AbortSignal.timeout(20_000),
		body: JSON.stringify({ kind: "login" }),
	});
	const data = (await res.json().catch(() => ({}))) as SsoHandoverResponse;
	return { ok: res.ok, data };
}

export async function loadOidcStepUp(action: string): Promise<OidcStepUpAvailability> {
	const res = await authFetch(`/api/auth/oidc/step-up?action=${encodeURIComponent(action)}`, { redirectOnUnauthorized: false });
	if (!res.ok) return { available: false };
	return (await res.json()) as OidcStepUpAvailability;
}

/** Start the provider re-authentication; resolves with the URL to navigate to. */
export async function startOidcStepUp(input: { action: string; targetUserId?: string; code?: string; returnTo: string }): Promise<string> {
	const res = await authFetch("/api/auth/oidc/step-up", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(input),
	});
	const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string; code?: string };
	if (!res.ok || !data.url) throw requestError(data, "Verification failed");
	return data.url;
}

/** The step-up grant the callback minted for `action`, for this session. */
export async function claimOidcStepUp(action: string): Promise<string> {
	const res = await authFetch("/api/auth/oidc/handover", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ kind: "step_up", action }),
	});
	const data = (await res.json().catch(() => ({}))) as SsoHandoverResponse;
	if (!res.ok || !data.stepUpToken) throw requestError(data, "Verification failed");
	return data.stepUpToken;
}

/** Remove the callback's markers from the address bar without a navigation. */
export function stripSearchParams(names: string[]): void {
	const url = new URL(window.location.href);
	let changed = false;
	for (const name of names) {
		if (url.searchParams.has(name)) {
			url.searchParams.delete(name);
			changed = true;
		}
	}
	if (changed) window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
}

/**
 * Once per page load, for a page whose step-up dialog offers OIDC: whether the provider just sent the
 * browser back for `action`. Returns a function that claims the grant, the error code, or null; the
 * markers are removed from the address bar either way.
 */
export function readOidcStepUpReturn(action: string): { claim: () => Promise<string> } | { error: string } | null {
	if (typeof window === "undefined") return null;
	const params = new URLSearchParams(window.location.search);
	const returned = params.get("oidc_step_up");
	const error = params.get("oidc_step_up_error");
	if (returned !== action && !error) return null;
	stripSearchParams(["oidc_step_up", "oidc_step_up_error"]);
	return returned === action ? { claim: () => claimOidcStepUp(action) } : { error: error ?? "invalid" };
}
