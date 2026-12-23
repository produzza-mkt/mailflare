import { eq } from "drizzle-orm";
import { getDb, type AppDatabase } from "@/db";
import { domains, mailboxes, users } from "@/db/schema";
import { getMailboxAccessLevel } from "@/lib/mailboxes/access";
import { formatEmailAddress, getEmailAddress } from "@/lib/email/address";
import { getMailboxAliasForAddress, getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { resolveMailboxDisplayName } from "@/lib/profile/identity-utils";
import { findVerifiedSendAs } from "@/lib/send-as/service";

export async function getAuthorizedSenderAddress(
	env: CloudflareEnv,
	input: {
		userId: string;
		from: string;
		mailboxId?: string | null;
	},
): Promise<{ fromAddr: string; mailboxId: string; sendAsId?: string }> {
	if (!input.mailboxId) throw new Error("Mailbox is required");

	const db = getDb(env);
	const [mailbox] = await db
		.select({
		localPart: mailboxes.localPart,
		displayName: mailboxes.displayName,
		type: mailboxes.type,
		ownerName: users.name,
		ownerEmail: users.email,
		hostname: domains.hostname,
		sendingProvider: domains.sendingProvider,
		domainId: mailboxes.domainId,
		useAllDomains: mailboxes.useAllDomains,
			id: mailboxes.id,
		})
		.from(mailboxes)
		.innerJoin(domains, eq(mailboxes.domainId, domains.id))
		.innerJoin(users, eq(mailboxes.userId, users.id))
		.where(eq(mailboxes.id, input.mailboxId))
		.limit(1);

	if (!mailbox) throw new Error("Mailbox not found");
	const [actor] = await db.select().from(users).where(eq(users.id, input.userId)).limit(1);
	if (!actor || actor.disabled || actor.deletedAt) throw new Error("Sender account not found");

	const access = await getMailboxAccessLevel(db, actor, mailbox.id);
	if (!access?.canSendOnBehalf) {
		throw new Error("You do not have permission to send from this mailbox");
	}

	const requestedAddress = getEmailAddress(input.from);
	const permittedAddresses = await getMailboxDomainAddresses(db, mailbox);
	if (!permittedAddresses.includes(requestedAddress.toLowerCase())) {
		// An outside address the user verified themselves (Settings > Inbox > Send as); it needs no mailbox
		// permission beyond sending from this mailbox, and goes out under the name the user gave it.
		const sendAs = await findVerifiedSendAs(env, actor.id, requestedAddress);
		if (!sendAs) throw new Error("Sender address does not match the selected mailbox");
		return { fromAddr: formatEmailAddress(sendAs.address, sendAs.name), mailboxId: mailbox.id, sendAsId: sendAs.id };
	}
	// The primary mailbox sends under the account name; every other mailbox
	// sends under its own. A masked alias hides both and sends under its own
	// label, or the bare address when it has none.
	const alias = await getMailboxAliasForAddress(db, mailbox.id, requestedAddress);
	const senderAddress = await getSendableAddress(db, mailbox, requestedAddress.toLowerCase(), alias?.masked ?? false);
	const senderName = alias?.masked
		? alias.label?.trim() || null
		: resolveMailboxDisplayName(mailbox, mailbox.ownerEmail, mailbox.ownerName);

	if (access.canSendAs) {
		return {
			fromAddr: formatEmailAddress(senderAddress, senderName),
			mailboxId: mailbox.id,
		};
	}

	// On-behalf sends keep the acting delegate's name for accountability, while
	// the mailbox side still resolves to the alias label or bare address — a
	// masked alias never exposes the mailbox owner's name either way.
	const mailboxName = senderName || senderAddress;
	return {
		fromAddr: formatEmailAddress(senderAddress, `${actor.name} on behalf of ${mailboxName}`),
		mailboxId: mailbox.id,
	};
}

/**
 * A reply goes out from the address that received the message, which may be on a receive-only domain
 * (no sending provider). It then leaves from the mailbox's own address, when that one can send. A masked
 * alias is never swapped: that would reveal the address it hides.
 */
async function getSendableAddress(
	db: AppDatabase,
	mailbox: { localPart: string; hostname: string; sendingProvider: string },
	address: string,
	masked: boolean,
): Promise<string> {
	const hostname = address.slice(address.lastIndexOf("@") + 1);
	if (masked || hostname === mailbox.hostname.toLowerCase() || mailbox.sendingProvider === "none") return address;
	const [domain] = await db.select({ provider: domains.sendingProvider }).from(domains).where(eq(domains.hostname, hostname)).limit(1);
	return domain?.provider === "none" ? `${mailbox.localPart}@${mailbox.hostname}`.toLowerCase() : address;
}
