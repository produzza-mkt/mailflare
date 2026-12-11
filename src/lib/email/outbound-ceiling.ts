import { and, count, eq, gt, lt, sum } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundSends, users } from "@/db/schema";
import { DEFAULT_SUBMISSION_PER_HOUR } from "@/lib/imap/config";
import { recordOutboundAlert } from "@/lib/email/outbound-usage";

/*
 * Fork (docs/outbound-delivery.md, "Sending ceiling"): a small brake on outbound volume, so one compromised account
 * (or a runaway integration) cannot burn the tenant's provider quota or reputation in an hour.
 *
 * - Per account: OUTBOUND_MAX_PER_HOUR messages (default 200, SMTP submission's SUBMISSION_MAX_PER_HOUR default) and
 *   OUTBOUND_MAX_RECIPIENTS_PER_HOUR recipients (default five times that), over the last hour.
 * - Per tenant (the whole install without multi-tenancy): OUTBOUND_TENANT_MAX_PER_HOUR messages (default 2000).
 * - "0" disables a ceiling.
 *
 * Every send through sendEmail (web, API, JMAP, SMTP submission, automatic replies) takes a slot. The slots live in
 * the tenant's own database (outbound_sends), not in memory like SubmissionLimiter: the ceiling then holds across
 * processes and restarts, and per tenant without module state. SMTP submission keeps its own limiter as well; its
 * defaults are the same numbers.
 */

const HOUR_MS = 60 * 60_000;
export const DEFAULT_TENANT_MAX_PER_HOUR = 2000;

export type CeilingLimits = { messages: number; recipients: number; tenantMessages: number };

function limit(raw: string | undefined, fallback: number): number {
	const value = Number(raw?.trim());
	return raw?.trim() && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function ceilingLimits(env: CloudflareEnv): CeilingLimits {
	const messages = limit(env.OUTBOUND_MAX_PER_HOUR, DEFAULT_SUBMISSION_PER_HOUR);
	return {
		messages,
		recipients: limit(env.OUTBOUND_MAX_RECIPIENTS_PER_HOUR, messages * 5),
		tenantMessages: limit(env.OUTBOUND_TENANT_MAX_PER_HOUR, DEFAULT_TENANT_MAX_PER_HOUR),
	};
}

/** The message of every ceiling refusal starts with this (the send routes answer 429, SMTP 451, JMAP forbiddenToSend). */
export const CEILING_PREFIX = "Sending limit reached";

/** The sender is over a sending ceiling; nothing was stored. `retryAfterMs` is a safe time to try again. */
export class OutboundCeilingError extends Error {
	constructor(message: string, readonly scope: "account" | "tenant", readonly retryAfterMs: number) {
		super(message);
		this.name = "OutboundCeilingError";
	}
}

/**
 * Takes a slot for one message to `recipients` addresses, or throws OutboundCeilingError (and tells the admins, once
 * per account or tenant and hour). `slotId` is the outbound job id.
 */
export async function takeSendingSlot(env: CloudflareEnv, userId: string, slotId: string, recipients: number, now = Date.now()): Promise<void> {
	const limits = ceilingLimits(env);
	if (!limits.messages && !limits.recipients && !limits.tenantMessages) return;
	const db = getDb(env);
	const since = new Date(now - HOUR_MS);
	const hour = new Date(now).toISOString().slice(0, 13);
	await db.delete(outboundSends).where(lt(outboundSends.createdAt, since));

	if (limits.messages || limits.recipients) {
		const [mine] = await db.select({ messages: count(), recipients: sum(outboundSends.recipients) }).from(outboundSends)
			.where(and(eq(outboundSends.userId, userId), gt(outboundSends.createdAt, since)));
		const messages = Number(mine?.messages ?? 0);
		const used = Number(mine?.recipients ?? 0);
		const overMessages = limits.messages > 0 && messages >= limits.messages;
		const overRecipients = limits.recipients > 0 && used + recipients > limits.recipients;
		if (overMessages || overRecipients) {
			const what = overMessages ? `${limits.messages} messages` : `${limits.recipients} recipients`;
			const [oldest] = await db.select({ at: outboundSends.createdAt }).from(outboundSends)
				.where(and(eq(outboundSends.userId, userId), gt(outboundSends.createdAt, since))).orderBy(outboundSends.createdAt).limit(1);
			const retryAfterMs = Math.max(60_000, (oldest?.at.getTime() ?? now) + HOUR_MS - now);
			const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
			const account = user?.email ?? userId;
			await recordOutboundAlert(env, {
				provider: "ceiling", scope: "account", period: `${hour}:${userId}`, threshold: 100,
				used: overMessages ? messages : used, limit: overMessages ? limits.messages : limits.recipients, reason: account,
			}, now, `Outbound sending ceiling: ${account} reached ${what} in an hour`).catch((error) => console.error("Recording the ceiling alert failed", error));
			throw new OutboundCeilingError(`${CEILING_PREFIX}: this account may send ${what} per hour. Try again in ${Math.ceil(retryAfterMs / 60_000)} minutes.`, "account", retryAfterMs);
		}
	}

	if (limits.tenantMessages) {
		const [all] = await db.select({ messages: count() }).from(outboundSends).where(gt(outboundSends.createdAt, since));
		const sent = Number(all?.messages ?? 0);
		if (sent >= limits.tenantMessages) {
			await recordOutboundAlert(env, {
				provider: "ceiling", scope: "tenant", period: hour, threshold: 100, used: sent, limit: limits.tenantMessages, reason: null,
			}, now, `Outbound sending ceiling: this install reached ${limits.tenantMessages} messages in an hour`).catch((error) => console.error("Recording the ceiling alert failed", error));
			throw new OutboundCeilingError(`${CEILING_PREFIX}: this organisation may send ${limits.tenantMessages} messages per hour. Try again later.`, "tenant", 5 * 60_000);
		}
	}

	await db.insert(outboundSends).values({ id: slotId, userId, recipients, createdAt: new Date(now) }).onConflictDoNothing();
}
