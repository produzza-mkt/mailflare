import type { ImportScope } from "@/lib/import-api/scopes";

/** A credential as the import API describes it; the secret only comes with the answer that issued it. */
export type ImportCredential = {
	id: string;
	name: string;
	prefix: string;
	scopes: ImportScope[];
	expiresAt: string;
	allowedIps: string[] | null;
};

export type IssuedImportCredential = {
	credential: ImportCredential;
	secret: string;
};
