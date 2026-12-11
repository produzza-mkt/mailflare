/**
 * Fork (docs/import-api.md): what an import credential may do. Every scope only creates or updates data; no scope
 * returns message bodies, event or contact contents, or file contents. `reconcile` returns counts and sizes only.
 * Kept free of server-only imports so tests and an admin form can import it.
 */
export const IMPORT_SCOPES = ["accounts", "mail", "settings", "calendar", "contacts", "drive", "sharing", "reconcile"] as const;
export type ImportScope = (typeof IMPORT_SCOPES)[number];

export const IMPORT_CREDENTIAL_PREFIX = "mfi_";
export const MAX_IMPORT_CREDENTIAL_DAYS = 30;

export function normalizeImportScopes(values: string[]): ImportScope[] {
	const allowed = new Set<string>(IMPORT_SCOPES);
	return [...new Set(values.map((value) => value.trim()).filter((value) => allowed.has(value)))] as ImportScope[];
}

export const isImportApiEnabled = (env: { MAILFLARE_IMPORT_API?: string }) => /^(1|true|yes|on)$/i.test(String(env.MAILFLARE_IMPORT_API ?? "").trim());
