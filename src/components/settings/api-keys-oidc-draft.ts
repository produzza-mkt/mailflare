/**
 * Fork (docs/sso-oidc.md, "Confirming your identity"): what the API keys page keeps in this tab's session storage
 * while the person confirms at the OIDC provider, so the page can finish the change when the provider sends them back.
 * Ten minutes, like the flow itself; read once.
 */

const STORAGE_KEY = "mailflare-api-key-oidc-draft";
const MAX_AGE_MS = 10 * 60 * 1000;

export type ApiKeyOidcDraft =
	| { kind: "create"; name: string; mcpAllowed: boolean; scopes: string[]; mailboxIds: string[]; savedAt: number }
	| { kind: "approve_own_sends"; keyId: string; savedAt: number };

type DraftInput = ApiKeyOidcDraft extends infer D ? (D extends ApiKeyOidcDraft ? Omit<D, "savedAt"> : never) : never;

export function saveApiKeyOidcDraft(draft: DraftInput): void {
	try {
		sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...draft, savedAt: Date.now() }));
	} catch {
		// Storage unavailable: the page asks again after the return.
	}
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string" && item.length <= 200) && value.length <= 100;

export function decodeApiKeyOidcDraft(raw: string | null, now: number): ApiKeyOidcDraft | null {
	if (!raw) return null;
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (!value || typeof value !== "object" || typeof value.savedAt !== "number" || now - value.savedAt > MAX_AGE_MS || value.savedAt > now + 60_000) return null;
	if (value.kind === "create" && typeof value.name === "string" && value.name.length <= 100 && typeof value.mcpAllowed === "boolean" && strings(value.scopes) && strings(value.mailboxIds)) {
		return { kind: "create", name: value.name, mcpAllowed: value.mcpAllowed, scopes: value.scopes, mailboxIds: value.mailboxIds, savedAt: value.savedAt };
	}
	if (value.kind === "approve_own_sends" && typeof value.keyId === "string" && value.keyId.length > 0 && value.keyId.length <= 191) {
		return { kind: "approve_own_sends", keyId: value.keyId, savedAt: value.savedAt };
	}
	return null;
}

export function takeApiKeyOidcDraft(): ApiKeyOidcDraft | null {
	try {
		const raw = sessionStorage.getItem(STORAGE_KEY);
		sessionStorage.removeItem(STORAGE_KEY);
		return decodeApiKeyOidcDraft(raw, Date.now());
	} catch {
		return null;
	}
}

/** The step-up action the provider sent this page back for (or `"error"` for a failed one), without consuming it. */
export function returnedOidcStepUpAction(search = typeof window === "undefined" ? "" : window.location.search): string | null {
	const params = new URLSearchParams(search);
	return params.get("oidc_step_up") ?? (params.get("oidc_step_up_error") ? "error" : null);
}
