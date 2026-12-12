import { authFetch } from "@/lib/auth/client";
import { retryAfterSeconds } from "@/lib/auth/retry-after";
import { ClientRequestError, requestError } from "@/lib/http/client-error";
import type { TranslationKey } from "@/lib/i18n/types";
import type { Translator } from "@/lib/i18n/utils";
import type { BindErrorKind, OidcAccountsResponse, SsoAccountsData, UncoveredAccount } from "./types";

/** The route's limit for a provider subject (`sub`, the Authentik user `uid` under `hashed_user_id`). */
export const OIDC_SUBJECT_MAX_LENGTH = 191;

/**
 * Accounts with no provider identity at all. `uncovered` also lists bound accounts (unmonitored, no refresh token),
 * and its `reason` hides the binding when offboarding is off or the account is an exempt primary admin, so the rows'
 * `linked` is used, and also checked against the bound identities of the same answer.
 */
export function unlinkedAccounts(data: OidcAccountsResponse): UncoveredAccount[] {
	if (!data.uncovered) return [];
	const bound = new Set((data.accounts ?? []).map((account) => account.userId));
	return data.uncovered.filter((account) => account.linked !== true && !bound.has(account.userId));
}

export async function loadSsoAccounts(): Promise<SsoAccountsData> {
	// One event is the least the route accepts; this page does not show the audit trail.
	const res = await authFetch("/api/admin/oidc/accounts?events=1");
	const data = (await res.json().catch(() => ({}))) as Partial<OidcAccountsResponse> & { error?: unknown };
	if (!res.ok) throw requestError(data, "Unable to load single sign-on accounts");
	const response: OidcAccountsResponse = { oidc: !!data.oidc, accounts: data.accounts ?? [], uncovered: data.uncovered ?? null };
	return { oidcEnabled: response.oidc && response.uncovered !== null, unlinked: unlinkedAccounts(response) };
}

/** A refused bind, with what the page needs to say why. */
export class BindError extends ClientRequestError {
	constructor(
		message: string,
		readonly kind: BindErrorKind,
		code?: string,
		readonly retryAfter?: number,
	) {
		super(message, code);
		this.name = "BindError";
	}
}

export function bindFailure(status: number, data: { error?: unknown; code?: unknown }, retryAfter: string | null): BindError {
	const message = typeof data.error === "string" ? data.error : "Unable to link the account";
	const code = typeof data.code === "string" ? data.code : undefined;
	if (status === 401) return new BindError(message, "verification", code);
	if (status === 409) return new BindError(message, "conflict", code);
	if (status === 404) return new BindError(message, "not_found", code);
	if (status === 429) return new BindError(message, "rate_limited", code, retryAfterSeconds(retryAfter));
	if (status === 400) return new BindError(message, "invalid", code);
	return new BindError(message, "failed", code);
}

/** Pre-binds an account that has no provider identity to the subject the provider gives that person. */
export async function bindOidcAccount(userId: string, subject: string, stepUpToken: string): Promise<void> {
	const res = await authFetch("/api/admin/oidc/accounts", {
		method: "POST",
		// With a proof attached, a 401 means the proof was refused, not that the session ended.
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ userId, action: "bind", subject: subject.trim(), stepUpToken }),
	});
	if (res.ok) return;
	const data = (await res.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
	throw bindFailure(res.status, data, res.headers.get("Retry-After"));
}

const BIND_ERROR_KEYS: Record<Exclude<BindErrorKind, "rate_limited">, TranslationKey> = {
	verification: "authError.verificationFailed",
	conflict: "ssoAccounts.error.conflict",
	not_found: "ssoAccounts.error.notFound",
	invalid: "ssoAccounts.error.invalid",
	failed: "ssoAccounts.error.failed",
};

/** The key for the route's machine `code` of a refused bind, or null to fall back to the status. */
export function bindCodeKey(code: string | undefined): TranslationKey | null {
	switch (code) {
		case "already_linked": return "ssoAccounts.error.alreadyLinked";
		case "subject_taken": return "ssoAccounts.error.subjectTaken";
		case "bind_conflict": return "ssoAccounts.error.conflict";
		case "sso_not_configured": return "ssoAccounts.notConfigured";
		case "account_not_found": return "ssoAccounts.error.notFound";
		case "invalid_subject":
		case "invalid_issuer":
		case "invalid_request": return "ssoAccounts.error.invalid";
		default: return null;
	}
}

/** The translated reason a bind was refused: by the route's `code`, else by the status. */
export function bindErrorText(error: unknown, t: Translator): string {
	if (!(error instanceof BindError)) return t("ssoAccounts.error.failed");
	if (error.kind !== "verification" && error.kind !== "rate_limited") {
		const key = bindCodeKey(error.code);
		if (key) return t(key);
	}
	if (error.kind === "rate_limited") return error.retryAfter ? t("ssoAccounts.error.rateLimitedWait", { seconds: error.retryAfter }) : t("authError.rateLimited");
	return t(BIND_ERROR_KEYS[error.kind]);
}
