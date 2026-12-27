import { inArray } from "drizzle-orm";
import { createAccountResponse } from "@/app/api/accounts/create";
import { domainOwnerIdsForAdmin } from "@/app/api/accounts/utils";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { isPasswordLoginEnabled } from "@/lib/auth/password-policy";
import type { SessionUser } from "@/lib/auth/types";
import { sendAccountSetupMail } from "./setup-mail";
import { createUserAccountSchema } from "@/lib/validators";

export type BulkAccountRow = { name: string; email: string; personalEmail: string; password?: string; role?: "admin" | "user"; sendSetupEmail?: boolean };
export type BulkAccountResult = { email: string; ok: boolean; emailed?: boolean; error?: string };

function randomPassword(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(24));
	return btoa(String.fromCharCode(...bytes)).replace(/[^a-zA-Z0-9]/g, "").padEnd(24, "x");
}

/** The domains this admin may create addresses on, by hostname. */
export async function managedDomainsByHostname(env: CloudflareEnv, actor: SessionUser) {
	const rows = await getDb(env).select().from(domains).where(inArray(domains.userId, domainOwnerIdsForAdmin(actor)));
	return new Map(rows.map((domain) => [domain.hostname.toLowerCase(), domain]));
}

/**
 * Creates plain user accounts one by one and mails each a setup link at the personal address: single sign-on setup when
 * it is configured, else a password reset. Without a password the account starts with one nobody knows.
 * The caller has already checked that the actor may manage users.
 */
export async function createAccountsFromRows(env: CloudflareEnv, actor: SessionUser, rows: BulkAccountRow[], requestUrl: string, sendSetupEmail = true): Promise<BulkAccountResult[]> {
	const oidc = getOidcConfig(env);
	const setupByLink = !!oidc && !isPasswordLoginEnabled(env);
	const byHostname = await managedDomainsByHostname(env, actor);
	const results: BulkAccountResult[] = [];

	for (const row of rows) {
		const email = row.email.trim().toLowerCase();
		const fail = (error: string) => results.push({ email, ok: false, error });
		const at = email.lastIndexOf("@");
		const domain = at > 0 ? byHostname.get(email.slice(at + 1)) : undefined;
		if (!domain) {
			fail("The domain is not one you manage");
			continue;
		}
		const password = row.password?.trim() || undefined;
		const sendSetup = row.sendSetupEmail ?? sendSetupEmail;
		const input = createUserAccountSchema.safeParse({
			name: row.name.trim() || undefined,
			username: email.slice(0, at),
			domainId: domain.id,
			password: password ?? (setupByLink ? undefined : randomPassword()),
			resetEmail: row.personalEmail.trim(),
			role: row.role ?? "user",
			sendSetupEmail: sendSetup,
		});
		if (!input.success) {
			const issue = input.error.issues[0];
			fail(`${issue?.path.join(".") || "row"}: ${issue?.message ?? "Invalid"}`);
			continue;
		}
		const response = await createAccountResponse(env, actor, input.data, requestUrl);
		const body = (await response.json().catch(() => ({}))) as { error?: unknown; account?: { id: string }; setup?: { emailed: boolean } };
		if (response.status !== 201 || !body.account) {
			fail(typeof body.error === "string" ? body.error : "Could not create the account");
			continue;
		}
		// With password sign-in off, creating the account already mailed the single sign-on link.
		let emailed = body.setup?.emailed ?? false;
		if (!body.setup && sendSetup) emailed = await sendAccountSetupMail(env, { userId: body.account.id, email, requestUrl });
		results.push({ email, ok: true, emailed });
	}
	return results;
}
