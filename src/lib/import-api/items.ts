import { and, eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { importItems } from "@/db/schema";

/**
 * Fork (docs/import-api.md): the map from the caller's source id (`sourceKey`, e.g. `gmail:<user>:<message id>`) to
 * what the import API created. Every create checks it first, so a retry after a lost answer, or a second run, returns
 * the existing item instead of creating another.
 */

export type ImportItemKind = "account" | "domain" | "alias" | "shared_mailbox" | "mailbox_access" | "folder" | "message" | "filter" | "event" | "card" | "drive_folder" | "drive_file" | "drive_share" | "drive_link";

export const MAX_SOURCE_KEY = 191;

export function validSourceKey(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const key = value.trim();
	return key && key.length <= MAX_SOURCE_KEY && !/[\u0000-\u001f\u007f]/.test(key) ? key : null;
}

export async function findImportItem(env: CloudflareEnv, sourceKey: string) {
	const [row] = await getDb(env).select().from(importItems).where(eq(importItems.sourceKey, sourceKey)).limit(1);
	return row ?? null;
}

/** Records a created item. A concurrent insert of the same key keeps the first row; the caller re-reads it. */
export async function saveImportItem(env: CloudflareEnv, input: { sourceKey: string; kind: ImportItemKind; targetId: string; userId: string | null; bytes?: number; credentialId: string }) {
	const now = new Date();
	await getDb(env)
		.insert(importItems)
		.values({ sourceKey: input.sourceKey, kind: input.kind, targetId: input.targetId, userId: input.userId, bytes: input.bytes ?? 0, credentialId: input.credentialId, createdAt: now, updatedAt: now })
		.onConflictDoNothing();
	return findImportItem(env, input.sourceKey);
}

export async function touchImportItem(env: CloudflareEnv, sourceKey: string) {
	await getDb(env).update(importItems).set({ updatedAt: new Date() }).where(eq(importItems.sourceKey, sourceKey));
}

/** Counts and bytes of imported items per kind for one user (reconciliation). */
export async function importItemTotals(env: CloudflareEnv, userId: string) {
	return getDb(env)
		.select({ kind: importItems.kind, count: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${importItems.bytes}), 0)` })
		.from(importItems)
		.where(and(eq(importItems.userId, userId)))
		.groupBy(importItems.kind);
}
