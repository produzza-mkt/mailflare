import { inArray } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { canManageUserAccount, canManageUsers, isPrimaryAdmin } from "@/lib/auth/admin";
import type { SessionUser } from "@/lib/auth/types";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { createAccountsFromRows, managedDomainsByHostname } from "./bulk-create";

/** Most rows one bulk call takes (same as the assistant's bulk tools). */
export const BULK_ACCOUNT_LIMIT = 50;

const address = z.string().trim().toLowerCase().email().max(254);

export const bulkCreateInput = z.object({
	accounts: z.array(z.record(z.string(), z.unknown())).min(1).max(BULK_ACCOUNT_LIMIT),
	sendSetupEmail: z.boolean().optional(),
});
export const bulkDisableInput = z.object({
	accounts: z.array(z.string().trim().min(1).max(254)).min(1).max(BULK_ACCOUNT_LIMIT),
});

export type BulkRowResult = { row: number; email?: string; status: "created" | "disabled" | "skipped" | "failed"; reason?: string; emailed?: boolean };

const rowSchema = z.object({
	name: z.string().trim().max(100).optional(),
	email: address.optional(),
	username: z.string().trim().min(1).max(64).optional(),
	domain: z.string().trim().toLowerCase().min(1).max(253).optional(),
	personalEmail: address.optional(),
	resetEmail: address.optional(),
	password: z.string().max(128).optional(),
	role: z.enum(["admin", "user"]).optional(),
	sendSetupEmail: z.boolean().optional(),
});

/** The one rule for who may use the bulk account tools: user management plus a licence that allows accounts. */
export async function mayManageAccountsInBulk(env: CloudflareEnv, user: SessionUser) {
	return canManageUsers(user) && (await getLicenseEntitlements(env)).canManageAccounts;
}

/** Creates up to 50 accounts; every row gets its own result and a bad row never stops the others. */
export async function bulkCreateAccounts(env: CloudflareEnv, actor: SessionUser, rawInput: unknown, requestUrl: string): Promise<{ results: BulkRowResult[]; created: number }> {
	const input = bulkCreateInput.parse(rawInput);
	const byHostname = await managedDomainsByHostname(env, actor);
	const results: BulkRowResult[] = input.accounts.map((_, row) => ({ row, status: "skipped" as const }));
	const ready: { index: number; row: Parameters<typeof createAccountsFromRows>[2][number] }[] = [];
	const seen = new Set<string>();
	const candidates: { index: number; email: string }[] = [];
	const parsedRows = input.accounts.map((raw, index) => {
		const parsed = rowSchema.safeParse(raw);
		if (!parsed.success) { results[index] = { row: index, status: "failed", reason: `${parsed.error.issues[0]?.path.join(".") || "row"}: ${parsed.error.issues[0]?.message ?? "Invalid"}` }; return null; }
		const data = parsed.data;
		let email = data.email;
		if (!email && data.username && data.domain) email = `${data.username.toLowerCase()}@${data.domain}`;
		if (!email) { results[index] = { row: index, status: "failed", reason: "Give email, or username and domain" }; return null; }
		results[index].email = email;
		const personalEmail = data.personalEmail ?? data.resetEmail;
		if (!personalEmail) { results[index] = { row: index, email, status: "failed", reason: "personalEmail (the reset email) is required" }; return null; }
		if (data.role === "admin" && !isPrimaryAdmin(actor)) { results[index] = { row: index, email, status: "failed", reason: "Only the primary admin can create admin accounts" }; return null; }
		candidates.push({ index, email });
		return { index, data, email, personalEmail };
	});
	const existing = new Set((candidates.length ? await getDb(env).select({ email: users.email }).from(users).where(inArray(users.email, candidates.map((item) => item.email))) : []).map((row) => row.email.toLowerCase()));
	for (const item of parsedRows) {
		if (!item) continue;
		const host = item.email.slice(item.email.lastIndexOf("@") + 1);
		if (seen.has(item.email)) results[item.index] = { row: item.index, email: item.email, status: "skipped", reason: "Listed twice" };
		else if (!byHostname.has(host)) results[item.index] = { row: item.index, email: item.email, status: "failed", reason: "The domain is not one you manage" };
		else if (existing.has(item.email)) results[item.index] = { row: item.index, email: item.email, status: "skipped", reason: "Already registered" };
		else {
			seen.add(item.email);
			ready.push({ index: item.index, row: { name: item.data.name ?? "", email: item.email, personalEmail: item.personalEmail, password: item.data.password, role: item.data.role, sendSetupEmail: item.data.sendSetupEmail ?? input.sendSetupEmail } });
		}
	}
	if (ready.length) {
		const outcomes = await createAccountsFromRows(env, actor, ready.map((item) => item.row), requestUrl, input.sendSetupEmail ?? true);
		outcomes.forEach((outcome, position) => {
			const index = ready[position].index;
			results[index] = outcome.ok
				? { row: index, email: outcome.email, status: "created", emailed: !!outcome.emailed }
				: { row: index, email: outcome.email, status: "failed", reason: outcome.error ?? "Could not create the account" };
		});
	}
	return { results, created: results.filter((result) => result.status === "created").length };
}

/** Disables up to 50 accounts by id or email. Refuses the primary admin, the caller and accounts the caller may not manage. */
export async function bulkDisableAccounts(env: CloudflareEnv, actor: SessionUser, rawInput: unknown): Promise<{ results: BulkRowResult[]; disabled: number }> {
	const input = bulkDisableInput.parse(rawInput);
	const wanted = input.accounts.map((value) => value.trim().toLowerCase());
	const db = getDb(env);
	const columns = { id: users.id, email: users.email, role: users.role, isPrimaryAdmin: users.isPrimaryAdmin, disabled: users.disabled, deletedAt: users.deletedAt };
	const unique = [...new Set(wanted)];
	const rows = [
		...(await db.select(columns).from(users).where(inArray(users.email, unique))),
		...(await db.select(columns).from(users).where(inArray(users.id, input.accounts.map((value) => value.trim())))),
	];
	const lookup = new Map<string, (typeof rows)[number]>();
	for (const row of rows) { lookup.set(row.email.toLowerCase(), row); lookup.set(row.id.toLowerCase(), row); }
	const results: BulkRowResult[] = [];
	const targets = new Map<string, number>();
	wanted.forEach((key, row) => {
		const account = lookup.get(key);
		const skip = (reason: string, email = account?.email ?? key): void => { results.push({ row, email, status: "skipped", reason }); };
		if (!account) skip("No such account");
		else if (account.id === actor.id) skip("This is you");
		else if (account.isPrimaryAdmin) skip("The primary admin cannot be disabled");
		else if (account.deletedAt) skip("Deleted");
		else if (account.disabled) skip("Already disabled");
		else if (!canManageUserAccount(actor, account)) skip("Only the primary admin can manage admin accounts");
		else if (targets.has(account.id)) skip("Listed twice");
		else { targets.set(account.id, row); results.push({ row, email: account.email, status: "disabled" }); }
	});
	if (targets.size) {
		try {
			await db.update(users).set({ disabled: true }).where(inArray(users.id, [...targets.keys()]));
		} catch (error) {
			for (const result of results) if (result.status === "disabled") { result.status = "failed"; result.reason = error instanceof Error ? error.message : "Could not disable"; }
		}
	}
	results.sort((a, b) => a.row - b.row);
	return { results, disabled: results.filter((result) => result.status === "disabled").length };
}
