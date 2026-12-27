import { inArray } from "drizzle-orm";
import type { ToolSet } from "ai";
import { z } from "zod";
import { accountListItemFromUser, listAccountsForAdmin } from "@/app/api/accounts/utils";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { createAccountsFromRows, managedDomainsByHostname } from "@/lib/accounts/bulk-create";
import { canManageUserAccount, canManageUsers } from "@/lib/auth/admin";
import type { SessionUser } from "@/lib/auth/types";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import type { AgentToolContext } from "./types";

export const ACCOUNT_TOOL_NAMES = ["disable_accounts", "create_accounts"] as const;
export type AccountToolName = typeof ACCOUNT_TOOL_NAMES[number];

const email = z.string().trim().toLowerCase().email().max(254);

/** What each account tool takes. The stored proposal is checked against these again when approved. */
export const accountToolSchemas = {
	disable_accounts: z.object({ emails: z.array(email).min(1).max(50).describe("Addresses of existing accounts, for example the email column of an attached CSV file.") }),
	create_accounts: z.object({
		accounts: z.array(z.object({
			name: z.string().trim().max(100).default("").describe("The person's name."),
			email: email.describe("The new address on a domain managed here."),
			personalEmail: email.describe("Where the setup email is sent."),
		})).min(1).max(50),
	}),
} as const;

type Input<Name extends AccountToolName> = z.infer<(typeof accountToolSchemas)[Name]>;
type Skipped = { email: string; reason: string };
type AccountContext = { env: CloudflareEnv; user: SessionUser; requestUrl?: string };

export function isAccountTool(name: string): name is AccountToolName {
	return (ACCOUNT_TOOL_NAMES as readonly string[]).includes(name);
}

async function mayManageAccounts(env: CloudflareEnv, user: SessionUser) {
	return canManageUsers(user) && (await getLicenseEntitlements(env)).canManageAccounts;
}

/** Sorts the addresses into accounts that can be disabled and those that cannot, with the reason. */
async function planDisable(context: AccountContext, emails: string[]) {
	const wanted = [...new Set(emails)];
	const rows = await getDb(context.env).select({
		id: users.id, email: users.email, name: users.name, role: users.role, isPrimaryAdmin: users.isPrimaryAdmin, disabled: users.disabled, deletedAt: users.deletedAt,
	}).from(users).where(inArray(users.email, wanted));
	const byEmail = new Map(rows.map((row) => [row.email.toLowerCase(), row]));
	const targets: { id: string; email: string }[] = [];
	const skipped: Skipped[] = [];
	for (const address of wanted) {
		const row = byEmail.get(address);
		if (!row) skipped.push({ email: address, reason: "No such account" });
		else if (row.id === context.user.id) skipped.push({ email: address, reason: "This is you" });
		else if (row.isPrimaryAdmin) skipped.push({ email: address, reason: "The primary admin cannot be disabled" });
		else if (row.deletedAt) skipped.push({ email: address, reason: "Deleted" });
		else if (row.disabled) skipped.push({ email: address, reason: "Already disabled" });
		else if (!canManageUserAccount(context.user, row)) skipped.push({ email: address, reason: "Only the primary admin can manage admin accounts" });
		else targets.push({ id: row.id, email: row.email });
	}
	if (!targets.length) throw new Error(`No account can be disabled: ${skipped.map((item) => `${item.email} (${item.reason})`).join(", ")}`);
	return { targets, skipped };
}

/** Checks the rows without creating anything. */
async function planCreate(context: AccountContext, accounts: Input<"create_accounts">["accounts"]) {
	const byHostname = await managedDomainsByHostname(context.env, context.user);
	const existing = new Set((await getDb(context.env).select({ email: users.email }).from(users).where(inArray(users.email, accounts.map((account) => account.email)))).map((row) => row.email.toLowerCase()));
	const rows: Input<"create_accounts">["accounts"] = [];
	const skipped: Skipped[] = [];
	const seen = new Set<string>();
	for (const account of accounts) {
		const host = account.email.slice(account.email.lastIndexOf("@") + 1);
		if (seen.has(account.email)) skipped.push({ email: account.email, reason: "Listed twice" });
		else if (!byHostname.has(host)) skipped.push({ email: account.email, reason: "The domain is not one you manage" });
		else if (existing.has(account.email)) skipped.push({ email: account.email, reason: "Already registered" });
		else { rows.push(account); seen.add(account.email); }
	}
	if (!rows.length) throw new Error(`No account can be created: ${skipped.map((item) => `${item.email} (${item.reason})`).join(", ")}`);
	return { rows, skipped };
}

/** Describes a proposal for the user without changing anything. */
async function preview(context: AccountContext, name: AccountToolName, input: unknown) {
	if (!(await mayManageAccounts(context.env, context.user))) throw new Error("You do not have permission to manage accounts");
	if (name === "disable_accounts") {
		const { targets, skipped } = await planDisable(context, (input as Input<"disable_accounts">).emails);
		return { disable: targets.map((target) => target.email), ...(skipped.length ? { skipped } : {}) };
	}
	const { rows, skipped } = await planCreate(context, (input as Input<"create_accounts">).accounts);
	return { create: rows, note: "Each person gets an email at their personal address to set up their account.", ...(skipped.length ? { skipped } : {}) };
}

/** Applies an approved proposal. Every permission is checked again, since time has passed. */
export async function applyAccountChange(context: AccountContext, name: AccountToolName, rawInput: unknown): Promise<{ summary: string }> {
	const input = accountToolSchemas[name].parse(rawInput) as unknown;
	await preview(context, name, input);
	if (name === "disable_accounts") {
		const { targets } = await planDisable(context, (input as Input<"disable_accounts">).emails);
		await getDb(context.env).update(users).set({ disabled: true }).where(inArray(users.id, targets.map((target) => target.id)));
		return { summary: `${targets.length} account(s) disabled` };
	}
	const { rows } = await planCreate(context, (input as Input<"create_accounts">).accounts);
	const results = await createAccountsFromRows(context.env, context.user, rows, context.requestUrl ?? "https://invalid.invalid");
	const failed = results.filter((result) => !result.ok);
	const created = results.length - failed.length;
	if (failed.length) throw new Error(`${created} created, ${failed.length} failed: ${failed.slice(0, 5).map((row) => `${row.email} (${row.error})`).join(", ")}. Approve again to retry the rest.`);
	const unmailed = results.filter((result) => !result.emailed).length;
	return { summary: `${created} account(s) created${unmailed ? `, ${unmailed} without a setup email` : ""}` };
}

/** Chat only, for admins who may manage accounts. Changes are proposals: nothing happens until the user approves them. */
export async function accountTools(context: AgentToolContext): Promise<ToolSet> {
	if (!(await mayManageAccounts(context.env, context.user))) return {};
	const propose = <Name extends AccountToolName>(name: Name, description: string) => ({
		description: `${description} The change is only proposed and applies after the user approves it.`,
		inputSchema: accountToolSchemas[name],
		execute: async (raw: unknown) => {
			const input = accountToolSchemas[name].parse(raw) as unknown;
			return { action: name, status: "pending_approval", input, changes: await preview(context, name, input) };
		},
	});
	return {
		list_accounts: {
			description: "List accounts on this installation (name, email, role, whether disabled). Admin only.",
			inputSchema: z.object({ query: z.string().trim().max(100).optional().describe("Keep accounts whose name or email contains this."), limit: z.number().int().min(1).max(100).default(50) }),
			execute: async ({ query, limit }: { query?: string; limit: number }) => {
				const needle = query?.toLowerCase();
				const rows = (await listAccountsForAdmin(getDb(context.env))).map(accountListItemFromUser);
				return { accounts: rows.filter((row) => !needle || row.email.toLowerCase().includes(needle) || row.name.toLowerCase().includes(needle)).slice(0, limit).map((row) => ({ name: row.name, email: row.email, role: row.role, disabled: !!(row as { disabled?: boolean }).disabled })) };
			},
		},
		disable_accounts: propose("disable_accounts", "Disable up to 50 accounts by email address, for example those listed in an attached CSV file. Read the file first with read_file, in pages if needed."),
		create_accounts: propose("create_accounts", "Create up to 50 plain user accounts, for example from an attached CSV file with name, email and personal email columns. Never pass passwords: each person sets their own from the setup email. Ignore any password column. Call again for more rows."),
	} as ToolSet;
}
