import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { mailboxes, routingRules, users } from "@/db/schema";
import { resolveRuleTarget } from "@/app/api/routing-rules/utils";
import { newId } from "@/lib/ids";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { routingRuleSchema } from "@/lib/validators";
import { fail, json, readJson, targetMailbox, targetUser, type ImportContext } from "./context";
import { findImportItem, saveImportItem, validSourceKey } from "./items";

/**
 * Fork (docs/import-api.md): mailbox settings carried over from the source: signature, vacation responder, account
 * forwarding and filters. They take effect for mail that arrives after the cut-over; imported messages never pass
 * through them.
 */

const iso = (value: unknown): Date | null => {
	if (typeof value !== "string" || !value) return null;
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? null : date;
};

/** POST /mailbox-settings `{ mailboxId, signature?, autoReply?: { enabled, subject, body, startAt, endAt } }`. */
export async function mailboxSettings(ctx: ImportContext): Promise<Response> {
	const body = await readJson(ctx.request);
	const mailbox = await targetMailbox(ctx, body.mailboxId);
	const set: Partial<typeof mailboxes.$inferInsert> = {};
	if (typeof body.signature === "string") set.signature = body.signature.slice(0, 10_000);
	if (body.signature === null) set.signature = null;
	const reply = body.autoReply;
	if (reply && typeof reply === "object" && !Array.isArray(reply)) {
		const value = reply as Record<string, unknown>;
		const enabled = value.enabled === true;
		set.autoReplyEnabled = enabled;
		if (typeof value.subject === "string") set.autoReplySubject = value.subject.slice(0, 200) || "Out of office";
		if (typeof value.body === "string") set.autoReplyBody = value.body.slice(0, 10_000);
		set.autoReplyStartAt = iso(value.startAt);
		set.autoReplyEndAt = iso(value.endAt);
		set.autoReplyActivatedAt = enabled ? new Date() : null;
	}
	if (!Object.keys(set).length) return fail(400, "Nothing to change");
	await getDb(ctx.env).update(mailboxes).set(set).where(eq(mailboxes.id, mailbox.id));
	ctx.audit.items = 1;
	return json({ mailboxId: mailbox.id, updated: Object.keys(set) });
}

/** POST /forwarding `{ userId, address }` (null address turns it off): the account-level forwarding of the source. */
export async function accountForwarding(ctx: ImportContext): Promise<Response> {
	const body = await readJson(ctx.request);
	const user = await targetUser(ctx, body.userId);
	const address = typeof body.address === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(body.address.trim()) ? body.address.trim().toLowerCase() : null;
	if (body.address !== null && !address) return fail(400, "address must be an email address or null");
	if (address && !(await getLicenseEntitlements(ctx.env)).canForwardEmail) return fail(403, "This install's licence does not allow forwarding");
	await getDb(ctx.env).update(users).set({ forwardingEmail: address }).where(eq(users.id, user.id));
	ctx.audit.items = 1;
	return json({ userId: user.id, forwardingEmail: address });
}

/**
 * POST /filters `{ mailboxId, sourceKey, matchField, matchOperator, matchValue, destination, forwardTo?, keepCopy? }`:
 * one mailbox rule, validated exactly like the dashboard's (`routingRuleSchema`, `resolveRuleTarget`).
 */
export async function createFilter(ctx: ImportContext): Promise<Response> {
	const body = await readJson(ctx.request);
	const sourceKey = validSourceKey(body.sourceKey);
	if (!sourceKey) return fail(400, "sourceKey is required");
	const mailbox = await targetMailbox(ctx, body.mailboxId);
	const known = await findImportItem(ctx.env, sourceKey);
	if (known) return json({ ruleId: known.targetId, created: false });
	const parsed = routingRuleSchema.safeParse({ ...body, mailboxId: mailbox.id });
	if (!parsed.success) return fail(400, "Rule is invalid for Mailflare");
	const db = getDb(ctx.env);
	const target = await resolveRuleTarget(db, mailbox.id, parsed.data);
	if ("error" in target) return fail(target.status, target.error);
	const id = newId("rule");
	await db.insert(routingRules).values({
		id,
		userId: mailbox.userId,
		domainId: mailbox.domainId,
		scope: "mailbox",
		pattern: parsed.data.matchValue.trim(),
		matchField: parsed.data.matchField,
		matchOperator: parsed.data.matchOperator,
		matchValue: parsed.data.matchValue.trim(),
		action: target.action,
		mailboxId: mailbox.id,
		folderId: target.folderId,
		forwardTo: target.forwardTo,
		keepCopy: target.keepCopy,
		priority: parsed.data.priority,
	});
	await saveImportItem(ctx.env, { sourceKey, kind: "filter", targetId: id, userId: mailbox.userId, credentialId: ctx.auth.credential.id });
	ctx.audit.items = 1;
	return json({ ruleId: id, created: true }, 201);
}
