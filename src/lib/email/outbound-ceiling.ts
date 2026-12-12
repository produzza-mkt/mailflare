import { and, count, eq, gt, like, lt, ne, notLike, sum } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundSends, users } from "@/db/schema";
import { DEFAULT_SUBMISSION_PER_HOUR } from "@/lib/imap/config";
import { recordOutboundAlert } from "@/lib/email/outbound-usage";
import { TenantMap } from "@/lib/tenancy";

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

/**
 * Fork rc2 (M7): automatic replies (vacation responders) have a small quota of their own, apart from the account's and
 * the instance's. Whoever writes in can trigger them, so they must not be able to use up what people send by hand.
 * Their slots are told apart by the id prefix (outbound_sends has no column for it).
 */
export const AUTOMATIC_MAX_PER_HOUR = 20;
export const AUTOMATIC_TENANT_MAX_PER_HOUR = 200;
const AUTOMATIC_PREFIX = "auto:";
const AUTOMATIC_LIMITS: CeilingLimits = { messages: AUTOMATIC_MAX_PER_HOUR, recipients: 0, tenantMessages: AUTOMATIC_TENANT_MAX_PER_HOUR };

/** The slot id of a job: automatic ones carry the prefix. */
export const sendingSlotId = (jobId: string, automatic: boolean) => (automatic ? AUTOMATIC_PREFIX + jobId : jobId);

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
 *
 * Concurrency (it used to count and then insert, so parallel sends all passed): the check and the insert run under an
 * in-memory async lock per tenant and kind (rc2 F3), so in this process the result is exact: with a ceiling of 2,
 * four sends at once let exactly 2 through. The lock covers the account and the tenant ceilings alike, hence one key
 * per tenant. The deployment is a single process.
 *
 * Inside the lock the window is counted before the slot is stored, then the slot is stored and the whole window
 * counted again (rc2 F2: every slot in it, this one included). With one process the second check never refuses; it
 * is the net against a second process on the same database (only then do sends race each other, and they may
 * refuse each other, the safe side). A send refused by the second check gives its slot back and does not alert
 * the admins (the hour was not full when it asked). `renew` replaces the slot a message took when it was
 * scheduled with one at the current time, for the check made when it falls due. `automatic` takes the slot from the
 * automatic quota instead (never counted in the account's or the instance's, never alerting the admins).
 */
export async function takeSendingSlot(env: CloudflareEnv, userId: string, slotId: string, recipients: number, now = Date.now(), options: { renew?: boolean; automatic?: boolean } = {}): Promise<void> {
	const automatic = !!options.automatic;
	const limits = automatic ? AUTOMATIC_LIMITS : ceilingLimits(env);
	if (!automatic && !limits.messages && !limits.recipients && !limits.tenantMessages) return;
	await withCeilingLock(automatic ? "automatic" : "manual", () => takeSlotLocked(env, limits, userId, slotId, recipients, now, options));
}

/** Tail of each lock's queue, per tenant (module-state.tsv); the key is the kind of slot, whose window is counted apart. */
const locks = new TenantMap<string, Promise<void>>();

async function withCeilingLock<T>(key: string, work: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	const run = previous.then(work);
	const tail = run.then(() => undefined, () => undefined);
	locks.set(key, tail);
	try {
		return await run;
	} finally {
		if (locks.get(key) === tail) locks.delete(key);
	}
}

async function takeSlotLocked(env: CloudflareEnv, limits: CeilingLimits, userId: string, slotId: string, recipients: number, now: number, options: { renew?: boolean; automatic?: boolean }): Promise<void> {
	const automatic = !!options.automatic;
	const slot = sendingSlotId(slotId, automatic);
	const kind = automatic ? like(outboundSends.id, `${AUTOMATIC_PREFIX}%`) : notLike(outboundSends.id, `${AUTOMATIC_PREFIX}%`);
	const db = getDb(env);
	const since = new Date(now - HOUR_MS);
	await db.delete(outboundSends).where(lt(outboundSends.createdAt, since));
	if (options.renew) await db.delete(outboundSends).where(eq(outboundSends.id, slot));
	const inWindow = and(kind, gt(outboundSends.createdAt, since), ne(outboundSends.id, slot));
	await enforceCeilings(env, limits, userId, now, inWindow, { messages: 1, recipients }, automatic, true);
	await db.insert(outboundSends).values({ id: slot, userId, recipients, createdAt: new Date(now) }).onConflictDoNothing();
	const wholeWindow = and(kind, gt(outboundSends.createdAt, since));
	try {
		// The net against another process on the same database: the lock above already made this exact in one process.
		await enforceCeilings(env, limits, userId, now, wholeWindow, { messages: 0, recipients: 0 }, automatic, false);
	} catch (error) {
		await db.delete(outboundSends).where(eq(outboundSends.id, slot)).catch((cause) => console.error("Releasing the sending slot failed", cause));
		throw error;
	}
}

/** Refuses when the slots matching `window` (plus `add`, the message not stored yet) are over a ceiling; `alert` false refuses without telling the admins. */
async function enforceCeilings(env: CloudflareEnv, limits: CeilingLimits, userId: string, now: number, window: SQL | undefined, add: { messages: number; recipients: number }, automatic: boolean, alert: boolean): Promise<void> {
	const db = getDb(env);
	const since = new Date(now - HOUR_MS);
	const hour = new Date(now).toISOString().slice(0, 13);

	if (limits.messages || limits.recipients) {
		const [mine] = await db.select({ messages: count(), recipients: sum(outboundSends.recipients) }).from(outboundSends)
			.where(and(eq(outboundSends.userId, userId), window));
		const messages = Number(mine?.messages ?? 0) + add.messages;
		const used = Number(mine?.recipients ?? 0) + add.recipients;
		const overMessages = limits.messages > 0 && messages > limits.messages;
		const overRecipients = limits.recipients > 0 && used > limits.recipients;
		if (overMessages || overRecipients) {
			if (automatic) throw new OutboundCeilingError(`${CEILING_PREFIX}: automatic replies are capped at ${limits.messages} messages per account and hour.`, "account", 60 * 60_000);
			const what = overMessages ? `${limits.messages} messages` : `${limits.recipients} recipients`;
			const [oldest] = await db.select({ at: outboundSends.createdAt }).from(outboundSends)
				.where(and(eq(outboundSends.userId, userId), gt(outboundSends.createdAt, since))).orderBy(outboundSends.createdAt).limit(1);
			const retryAfterMs = Math.max(60_000, (oldest?.at.getTime() ?? now) + HOUR_MS - now);
			const [user] = await db.select({ email: users.email }).from(users).where(eq(users.id, userId)).limit(1);
			const account = user?.email ?? userId;
			if (alert) await recordOutboundAlert(env, {
				provider: "ceiling", scope: "account", period: `${hour}:${userId}`, threshold: 100,
				used: overMessages ? limits.messages : limits.recipients, limit: overMessages ? limits.messages : limits.recipients, reason: account,
			}, now, `Outbound sending ceiling: ${account} reached ${what} in an hour`).catch((error) => console.error("Recording the ceiling alert failed", error));
			throw new OutboundCeilingError(`${CEILING_PREFIX}: this account may send ${what} per hour. Try again in ${Math.ceil(retryAfterMs / 60_000)} minutes.`, "account", retryAfterMs);
		}
	}

	if (limits.tenantMessages) {
		const [all] = await db.select({ messages: count() }).from(outboundSends).where(window);
		const sent = Number(all?.messages ?? 0) + add.messages;
		if (sent > limits.tenantMessages) {
			if (automatic) throw new OutboundCeilingError(`${CEILING_PREFIX}: automatic replies are capped at ${limits.tenantMessages} messages per organisation and hour.`, "tenant", 5 * 60_000);
			if (alert) await recordOutboundAlert(env, {
				provider: "ceiling", scope: "tenant", period: hour, threshold: 100, used: limits.tenantMessages, limit: limits.tenantMessages, reason: null,
			}, now, `Outbound sending ceiling: this install reached ${limits.tenantMessages} messages in an hour`).catch((error) => console.error("Recording the ceiling alert failed", error));
			throw new OutboundCeilingError(`${CEILING_PREFIX}: this organisation may send ${limits.tenantMessages} messages per hour. Try again later.`, "tenant", 5 * 60_000);
		}
	}
}
