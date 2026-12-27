import { eq, inArray } from "drizzle-orm";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { setDefaultPromotions } from "@/lib/promotions/settings";
import { domains, mailboxAliases, mailboxes, users } from "@/db/schema";
import { hashPassword, PASSWORDLESS_PASSWORD_HASH } from "@/lib/auth/password";
import { isPasswordLoginEnabled } from "@/lib/auth/password-policy";
import { trustedResetOrigin } from "@/lib/auth/password-reset-utils";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { sendAccountSetupMail } from "@/lib/accounts/setup-mail";
import { createSetupLinks, sendSetupEmails } from "@/lib/auth/oidc/setup";
import { getServerTranslator } from "@/lib/i18n/server";
import { ensureBookingUsername } from "@/lib/booking/username";
import { rollbackEmailRoutingRuleChanges } from "@/lib/cloudflare-api";
import type { CfEmailRoutingRuleChange } from "@/lib/cloudflare-api.types";
import { normalizeRecipientLocalPart } from "@/lib/email/recipient-address";
import { newId } from "@/lib/ids";
import { isReportAddressReserved } from "@/lib/deliverability/report-address";
import { getAccountSeatError } from "@/lib/licenses/seats";
import { ensureMailboxDomainRouting } from "@/lib/mailboxes/domain-addresses";
import type { CreateUserAccountInput } from "./types";
import { accountListItemFromUser, domainOwnerIdsForAdmin, getDomainForAdmin } from "./utils";

type AccountAdminActor = {
	id: string;
	canManageMailboxes: boolean;
	createdByUserId: string | null;
};

/** Shared by dashboard and admin API/MCP account creation. */
export async function createAccountResponse(env: CloudflareEnv, actor: AccountAdminActor, input: CreateUserAccountInput, requestUrl?: string) {
	// Password sign-in off with single sign-on on: the new account has no password and gets a setup link instead.
	const oidc = getOidcConfig(env);
	const setupByLink = !!oidc && !isPasswordLoginEnabled(env);
	// A setup email lets the new person choose the password, so none is needed up front.
	const setupByEmail = !!input.sendSetupEmail && !!input.resetEmail && !!requestUrl;
	if (!input.password && !setupByLink && !setupByEmail) return NextResponse.json({ error: "Enter a password of at least 8 characters" }, { status: 400 });
	const seatError = await getAccountSeatError(env);
	if (seatError) return NextResponse.json({ error: seatError }, { status: 403 });
	const db = getDb(env);
	const adminUserId = actor.id;
	const domainOwnerIds = domainOwnerIdsForAdmin(actor);
	const primaryDomain = await getDomainForAdmin(db, actor, input.domainId);
	if (!primaryDomain) return NextResponse.json({ error: "Domain not found" }, { status: 404 });
	const username = input.username.toLowerCase().trim();
	const email = `${username}@${primaryDomain.hostname}`;
	const requested = [{ domainId: primaryDomain.id, localPart: username }, ...input.aliases];
	const ownedDomains = await db.select().from(domains).where(inArray(domains.userId, domainOwnerIds));
	const byId = new Map(ownedDomains.map((domain) => [domain.id, domain]));
	const seen = new Set<string>();
	for (const [index, address] of requested.entries()) {
		const domain = byId.get(address.domainId);
		if (!domain || (index > 0 && domain.status !== "active")) {
			return NextResponse.json({ error: "Choose an active alias domain owned by this admin account" }, { status: 400 });
		}
		const localPart = normalizeRecipientLocalPart(address.localPart);
		if (!localPart) return NextResponse.json({ error: "Enter a valid address username" }, { status: 400 });
		if (await isReportAddressReserved(env, domain.id, localPart)) {
			return NextResponse.json({ error: "This address is reserved for DMARC reports" }, { status: 409 });
		}
		const key = `${localPart}@${domain.id}`;
		if (seen.has(key)) {
			return NextResponse.json({ error: "Each alias must be distinct from the primary address and other aliases" }, { status: 400 });
		}
		seen.add(key);
	}
	const [registered] = await db.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
	if (registered) return NextResponse.json({ error: "Email already registered" }, { status: 409 });
	// A subquery avoids one bound parameter per selected domain.
	const ownedDomainIds = db.select({ id: domains.id }).from(domains).where(inArray(domains.userId, domainOwnerIds));
	const [existingMailboxes, existingAliases] = await Promise.all([
		db.select({ domainId: mailboxes.domainId, localPart: mailboxes.localPart }).from(mailboxes).where(inArray(mailboxes.domainId, ownedDomainIds)),
		db.select({ domainId: mailboxAliases.domainId, localPart: mailboxAliases.localPart }).from(mailboxAliases).where(inArray(mailboxAliases.domainId, ownedDomainIds)),
	]);
	if ([...existingMailboxes, ...existingAliases].some((address) => seen.has(`${normalizeRecipientLocalPart(address.localPart)}@${address.domainId}`))) {
		return NextResponse.json({ error: "An email address is already assigned to a mailbox or alias" }, { status: 409 });
	}

	const userId = newId("usr");
	const mailboxId = newId("mbx");
	const mailbox = { id: mailboxId, userId, domainId: primaryDomain.id, localPart: username, displayName: username, useAllDomains: input.useAllDomains };
	const changes: CfEmailRoutingRuleChange[] = [];
	let inserted = false;
	try {
		const accountInsert = db.insert(users).values({
			id: userId, email, passwordHash: input.password ? hashPassword(input.password) : PASSWORDLESS_PASSWORD_HASH, resetEmail: input.resetEmail ?? null, name: input.name ?? username,
			role: input.role, createdByUserId: adminUserId, remoteContentMode: "ask",
		}).returning();
		const mailboxInsert = db.insert(mailboxes).values(mailbox);
		// Seven bound columns per alias — the four fields below plus the
		// created_at, enabled and masked defaults: 14 rows fit D1's 100-parameter limit.
		const aliasInserts = Array.from({ length: Math.ceil(input.aliases.length / 14) }, (_, index) =>
			db.insert(mailboxAliases).values(input.aliases.slice(index * 14, (index + 1) * 14).map((alias) => ({
				id: newId("als"), mailboxId, domainId: alias.domainId, localPart: alias.localPart,
			}))),
		);
		// D1 batches are atomic: aliases and their owner either all exist or none do.
		const [accounts] = await db.batch([accountInsert, mailboxInsert, ...aliasInserts]);
		inserted = true;
		await setDefaultPromotions(db, mailbox.id);
		await ensureBookingUsername(env, userId, email);
		await ensureMailboxDomainRouting(env, db, mailbox, changes);
		const setup = setupByLink && oidc ? await offerSetup(env, { userId, requestUrl, label: oidc.label, hasRecoveryEmail: !!input.resetEmail && input.sendSetupEmail !== false }) : undefined;
		// With password sign-in on, the admin chose whether to mail the new person their setup link.
		const mailed = !setupByLink && input.sendSetupEmail && input.resetEmail && requestUrl
			? { emailed: await sendAccountSetupMail(env, { userId, email, requestUrl }) }
			: undefined;
		const outcome = setup ?? mailed;
		return NextResponse.json({ account: accountListItemFromUser(accounts[0]), ...(outcome ? { setup: outcome } : {}) }, { status: 201 });
	} catch (error) {
		const cleanup = await Promise.allSettled([
			rollbackEmailRoutingRuleChanges(env, changes),
			...(inserted ? [db.delete(users).where(eq(users.id, userId))] : []),
		]);
		if (cleanup.some((result) => result.status === "rejected")) {
			return NextResponse.json({ error: "Account creation failed and cleanup could not finish. Check the account and Cloudflare routing before retrying." }, { status: 502 });
		}
		if (isUniqueConstraintError(error)) {
			return NextResponse.json({ error: "An email address is already assigned" }, { status: 409 });
		}
		return NextResponse.json({ error: "Failed to create account mailbox routing. Please try again." }, { status: 502 });
	}
}

/** Mails the setup link to the recovery address, else hands the link back for the admin to pass on. */
async function offerSetup(
	env: CloudflareEnv,
	input: { userId: string; requestUrl?: string; label: string; hasRecoveryEmail: boolean },
): Promise<{ emailed: boolean; link?: string; error?: string }> {
	const origin = input.requestUrl ? trustedResetOrigin(env, input.requestUrl) : null;
	if (!origin) return { emailed: false, error: "app_url_required" };
	try {
		if (input.hasRecoveryEmail) {
			const [result] = await sendSetupEmails(env, { userIds: [input.userId], origin, label: input.label, t: await getServerTranslator() });
			if (result?.status === "sent") return { emailed: true };
		}
		const [created] = await createSetupLinks(env, { userIds: [input.userId], origin });
		return { emailed: false, link: created?.link };
	} catch (error) {
		console.error("SSO setup link for a new account failed", error);
		return { emailed: false, error: "failed" };
	}
}
