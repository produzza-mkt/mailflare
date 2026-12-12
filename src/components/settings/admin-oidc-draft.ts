/**
 * Fork (docs/sso-oidc.md, "Confirming your identity"): what the admin pages "Accounts without SSO" and "Import
 * credentials" keep in this tab's session storage while the primary admin confirms at the OIDC provider, so the page can
 * finish the action when the provider sends them back. Ten minutes, like the flow itself; read once. Like
 * api-keys-oidc-draft.ts. The server still checks the grant against the action and, for a bind, the target account.
 */

const STORAGE_KEY = "mailflare-admin-oidc-draft";
const MAX_AGE_MS = 10 * 60 * 1000;

export type AdminOidcDraft =
	| { kind: "oidc_bind"; userId: string; email: string; subject: string; savedAt: number }
	| { kind: "import_credential"; name: string; scopes: string[]; savedAt: number };

type DraftInput = AdminOidcDraft extends infer D ? (D extends AdminOidcDraft ? Omit<D, "savedAt"> : never) : never;

export function saveAdminOidcDraft(draft: DraftInput): void {
	try {
		sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ ...draft, savedAt: Date.now() }));
	} catch {
		// Storage unavailable: the page asks again after the return.
	}
}

const text = (value: unknown, max: number): value is string => typeof value === "string" && value.length > 0 && value.length <= max;

export function decodeAdminOidcDraft(raw: string | null, now: number): AdminOidcDraft | null {
	if (!raw) return null;
	let value: Record<string, unknown>;
	try {
		value = JSON.parse(raw) as Record<string, unknown>;
	} catch {
		return null;
	}
	if (!value || typeof value !== "object" || typeof value.savedAt !== "number" || now - value.savedAt > MAX_AGE_MS || value.savedAt > now + 60_000) return null;
	if (value.kind === "oidc_bind" && text(value.userId, 191) && text(value.email, 320) && text(value.subject, 191)) {
		return { kind: "oidc_bind", userId: value.userId, email: value.email, subject: value.subject, savedAt: value.savedAt };
	}
	if (value.kind === "import_credential" && text(value.name, 100) && Array.isArray(value.scopes) && value.scopes.length <= 20 && value.scopes.every((scope) => text(scope, 50))) {
		return { kind: "import_credential", name: value.name, scopes: value.scopes as string[], savedAt: value.savedAt };
	}
	return null;
}

/** The saved draft of `kind`, removed from storage either way. */
export function takeAdminOidcDraft<K extends AdminOidcDraft["kind"]>(kind: K): Extract<AdminOidcDraft, { kind: K }> | null {
	try {
		const raw = sessionStorage.getItem(STORAGE_KEY);
		sessionStorage.removeItem(STORAGE_KEY);
		const draft = decodeAdminOidcDraft(raw, Date.now());
		return draft?.kind === kind ? (draft as Extract<AdminOidcDraft, { kind: K }>) : null;
	} catch {
		return null;
	}
}
