import { authFetch } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";
import { IMPORT_SCOPES, type ImportScope } from "@/lib/import-api/scopes";
import type { TranslationKey } from "@/lib/i18n/types";
import type { IssuedImportCredential } from "./types";

/** Each import scope with the key of its description. */
export function importScopeOptions(): { value: ImportScope; descriptionKey: TranslationKey }[] {
	return IMPORT_SCOPES.map((value) => ({ value, descriptionKey: `importCredentials.scope.${value}` as TranslationKey }));
}

/** The `accounts` scope creates accounts and pre-binds them to provider identities, so issuing it needs a step-up (rc2 F1). */
export function importCredentialNeedsStepUp(scopes: readonly ImportScope[]): boolean {
	return scopes.includes("accounts");
}

/** Whether the import API is switched on (`MAILFLARE_IMPORT_API`); a credential issued while it is off does nothing. */
export async function loadImportApiEnabled(): Promise<boolean> {
	const res = await authFetch("/api/admin/import-credentials");
	const data = (await res.json().catch(() => ({}))) as { enabled?: unknown; error?: unknown };
	if (!res.ok) throw requestError(data, "Unable to load the import API settings");
	return data.enabled === true;
}

/** Issues a credential. The secret is in this answer only; the server keeps its hash. */
export async function requestImportCredential(input: { name: string; scopes: ImportScope[] }, stepUpToken?: string): Promise<IssuedImportCredential> {
	const res = await authFetch("/api/admin/import-credentials", {
		method: "POST",
		// With a proof attached, a 401 means the proof was refused, not that the session ended.
		redirectOnUnauthorized: !stepUpToken,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ name: input.name.trim(), scopes: input.scopes, ...(stepUpToken ? { stepUpToken } : {}) }),
	});
	const data = (await res.json().catch(() => ({}))) as Partial<IssuedImportCredential> & { error?: unknown; code?: unknown };
	if (!res.ok || typeof data.secret !== "string" || !data.credential) throw requestError(data, "Unable to issue the credential");
	return { credential: data.credential, secret: data.secret };
}
