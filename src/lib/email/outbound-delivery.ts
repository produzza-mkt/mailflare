import { and, eq, inArray, lt } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundDelivery, outboundJobs } from "@/db/schema";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { isIdempotentProvider, type ProviderOutcome } from "@/lib/email/outbound-outcome";

/*
 * Fork (docs/outbound-delivery.md): retry semantics for outbound mail.
 *
 * A job is claimed with a lease (owner id + expiry) before the provider is called. While it is retrying, the job row
 * says `retrying` and `outbound_delivery` holds the schedule, so the state survives restarts; the queue only carries
 * wake-ups, and the delivery sweep catches any wake-up that was lost. `message.failed` fires once, from the one
 * conditional update that moves the job to `failed`.
 */

type Db = ReturnType<typeof getDb>;

/** How long a claimed job belongs to one worker. Provider requests time out after two minutes (PROVIDER_TIMEOUT_MS). */
export const LEASE_MS = 15 * 60_000;
/** Resend keeps an idempotency key for 24 hours: an ambiguous attempt is retried under it only within this time. */
export const AMBIGUOUS_RETRY_CAP_MS = 23 * 60 * 60_000;
export const DEFAULT_RETRY_HOURS = 24;
const FIRST_RETRY_MS = 30_000;
const MAX_RETRY_GAP_MS = 60 * 60_000;
/** The last try is moved up to the deadline when the next one would land after it, unless it is this close. */
const LAST_TRY_MARGIN_MS = 30_000;

/** The retry window (OUTBOUND_RETRY_HOURS, 1 to 72 hours, default 24). */
export function retryWindowMs(env: CloudflareEnv): number {
	const raw = Number((env as unknown as Record<string, string | undefined>).OUTBOUND_RETRY_HOURS);
	const hours = Number.isFinite(raw) && raw > 0 ? Math.min(72, Math.max(1, raw)) : DEFAULT_RETRY_HOURS;
	return hours * 60 * 60_000;
}

/**
 * The wait after the n-th failed attempt: 30 s doubling to an hour (30 s, 1, 2, 4, 8, 16, 32 min, then hourly), with
 * ±20 % jitter so a provider coming back is not hit by every queued message in the same second.
 */
export function retryDelayMs(failures: number, random: () => number = Math.random): number {
	const base = Math.min(MAX_RETRY_GAP_MS, FIRST_RETRY_MS * 2 ** Math.max(0, failures - 1));
	return Math.round(base * (0.8 + 0.4 * random()));
}

/** Whole seconds: timestamps are stored in seconds, and a wake-up must name the same instant as the row. */
const toSecond = (ms: number) => new Date(Math.ceil(ms / 1000) * 1000);

export type Lease = { jobId: string; messageId: string; owner: string };
export type DeliveryRow = typeof outboundDelivery.$inferSelect;

export async function getDeliveryRow(db: Db, jobId: string): Promise<DeliveryRow | null> {
	const [row] = await db.select().from(outboundDelivery).where(eq(outboundDelivery.jobId, jobId)).limit(1);
	return row ?? null;
}

/**
 * Claims a job for one attempt. The job flips to `sending` in one conditional update (so cancel and a second worker
 * cannot both win), then the lease is written. With `dueAt`, the job must still hold that send time.
 */
export async function claimDeliveryJob(db: Db, jobId: string, messageId: string, options: { from: ("queued" | "retrying")[]; dueAt?: Date | null }): Promise<Lease | null> {
	const now = new Date();
	const claimed = await db
		.update(outboundJobs)
		.set({ status: "sending", updatedAt: now })
		.where(and(
			eq(outboundJobs.id, jobId),
			inArray(outboundJobs.status, options.from),
			...(options.dueAt ? [eq(outboundJobs.scheduledAt, options.dueAt)] : []),
		))
		.returning({ id: outboundJobs.id });
	if (!claimed.length) return null;
	const owner = crypto.randomUUID();
	const lease = { state: "sending", leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), callStartedAt: null, updatedAt: now };
	await db.insert(outboundDelivery).values({ jobId, messageId, ...lease }).onConflictDoUpdate({ target: outboundDelivery.jobId, set: lease });
	return { jobId, messageId, owner };
}

/**
 * Records that the provider is about to be called under this lease, and returns the Message-ID every attempt sends.
 * Null when the lease was lost (another worker took the job over): the caller must not call the provider.
 */
export async function noteProviderCall(env: CloudflareEnv, lease: Lease, provider: string, mintMessageId: () => string): Promise<{ rfcMessageId: string; row: DeliveryRow } | null> {
	const db = getDb(env);
	const row = await getDeliveryRow(db, lease.jobId);
	if (!row || row.leaseOwner !== lease.owner) return null;
	const now = Date.now();
	const rfcMessageId = row.rfcMessageId ?? mintMessageId();
	const firstAttemptAt = row.firstAttemptAt ?? new Date(now);
	const updated = await db
		.update(outboundDelivery)
		.set({
			callStartedAt: new Date(now),
			attempts: row.attempts + 1,
			provider,
			rfcMessageId,
			firstAttemptAt,
			deadlineAt: row.deadlineAt ?? new Date(firstAttemptAt.getTime() + retryWindowMs(env)),
			updatedAt: new Date(now),
		})
		.where(and(eq(outboundDelivery.jobId, lease.jobId), eq(outboundDelivery.leaseOwner, lease.owner)))
		.returning({ jobId: outboundDelivery.jobId });
	return updated.length ? { rfcMessageId, row: { ...row, attempts: row.attempts + 1, provider, rfcMessageId, firstAttemptAt } } : null;
}

/** The provider took the message. Written even when the lease was lost: what the provider says beats our bookkeeping. */
export async function recordAccepted(db: Db, jobId: string, provider: string | null): Promise<void> {
	const now = new Date();
	await db
		.update(outboundDelivery)
		.set({ state: "sent", lastOutcome: "accepted", lastError: null, leaseOwner: null, leaseExpiresAt: null, callStartedAt: null, nextAttemptAt: null, ...(provider ? { provider } : {}), updatedAt: now })
		.where(eq(outboundDelivery.jobId, jobId));
}

export type FailureResult =
	| { state: "retrying"; nextAttemptAt: Date; reason: string }
	| { state: "failed" | "unconfirmed"; reason: string; fired: boolean }
	| { state: "lost" };

type Context = { userId: string; messageId: string; jobId: string };

/**
 * Ends a job for good: `failed` (nothing reached the recipient) or `unconfirmed` (an attempt may have). The job moves
 * to `failed` in one conditional update and only that update fires `message.failed`, so it fires once.
 */
export async function finalizeDelivery(env: CloudflareEnv, lease: Lease | null, ctx: Context, state: "failed" | "unconfirmed", reason: string): Promise<FailureResult> {
	const db = getDb(env);
	const now = new Date();
	const set = { state, lastError: reason, leaseOwner: null, leaseExpiresAt: null, callStartedAt: null, nextAttemptAt: null, updatedAt: now };
	if (lease) {
		const fenced = await db.update(outboundDelivery).set(set)
			.where(and(eq(outboundDelivery.jobId, ctx.jobId), eq(outboundDelivery.leaseOwner, lease.owner)))
			.returning({ jobId: outboundDelivery.jobId });
		if (!fenced.length) return { state: "lost" };
	} else {
		await db.insert(outboundDelivery).values({ jobId: ctx.jobId, messageId: ctx.messageId, ...set }).onConflictDoUpdate({ target: outboundDelivery.jobId, set });
	}
	const moved = await db
		.update(outboundJobs)
		.set({ status: "failed", error: reason, updatedAt: now })
		.where(and(eq(outboundJobs.id, ctx.jobId), inArray(outboundJobs.status, ["queued", "sending", "retrying"])))
		.returning({ id: outboundJobs.id });
	if (!moved.length) return { state, reason, fired: false };
	await db.update(messages).set({ status: "failed" }).where(eq(messages.id, ctx.messageId));
	await dispatchWebhooks(env, ctx.userId, "message.failed", {
		messageId: ctx.messageId,
		error: reason,
		...(state === "unconfirmed" ? { uncertain: true } : {}),
	});
	return { state, reason, fired: true };
}

const UNCONFIRMED_REASON = "The sending service did not confirm this message and may have delivered it. It was not sent again, to avoid a duplicate; check with the recipient before resending.";

/**
 * Decides what a failed attempt leads to: a retry at the next slot of the schedule, or the end of the job.
 *
 * - permanent: fails now.
 * - temporary: retried with backoff and jitter, never earlier than `Retry-After` or a known quota reset, until the
 *   retry window ends; the last try is moved up to the deadline.
 * - ambiguous: retried only on a provider that deduplicates (Resend, same idempotency key and body), and only within
 *   23 hours of the first ambiguous attempt; elsewhere the job ends `unconfirmed` at once (at most one copy, never two).
 * Once any attempt was ambiguous, the job can only end `unconfirmed`, never plain `failed`.
 */
export async function recordFailedAttempt(env: CloudflareEnv, lease: Lease, ctx: Context, outcome: Exclude<ProviderOutcome, { kind: "accepted" }>, provider: string | null, options: { random?: () => number; now?: number } = {}): Promise<FailureResult> {
	const db = getDb(env);
	const now = options.now ?? Date.now();
	const row = await getDeliveryRow(db, ctx.jobId);
	if (!row || row.leaseOwner !== lease.owner) return { state: "lost" };
	const reason = outcome.reason.slice(0, 500);
	const ambiguous = outcome.kind === "ambiguous";
	const ambiguousSince = row.ambiguousSince?.getTime() ?? (ambiguous ? now : null);
	const wasAmbiguous = ambiguousSince !== null;
	const endState = wasAmbiguous ? "unconfirmed" : "failed";

	if (outcome.kind === "permanent") return finalizeDelivery(env, lease, ctx, endState, wasAmbiguous ? `${reason} ${UNCONFIRMED_REASON}` : reason);
	if (ambiguous && (outcome.final || !isIdempotentProvider(provider))) return finalizeDelivery(env, lease, ctx, "unconfirmed", UNCONFIRMED_REASON);

	const deadline = row.deadlineAt?.getTime() ?? (row.firstAttemptAt?.getTime() ?? now) + retryWindowMs(env);
	const cap = wasAmbiguous ? Math.min(deadline, ambiguousSince + AMBIGUOUS_RETRY_CAP_MS) : deadline;
	let wait = retryDelayMs(Math.max(1, row.attempts), options.random);
	if (outcome.retryAfterMs) wait = Math.max(wait, outcome.retryAfterMs);
	if (outcome.kind === "temporary" && outcome.resetAt) wait = Math.max(wait, outcome.resetAt - now + Math.round(60_000 * (options.random ?? Math.random)()));
	let next = now + wait;
	if (next > cap) {
		if (cap - now <= LAST_TRY_MARGIN_MS) {
			const ended = wasAmbiguous ? UNCONFIRMED_REASON : `Gave up after ${row.attempts} attempts: ${reason}`;
			return finalizeDelivery(env, lease, ctx, endState, ended);
		}
		next = cap;
	}
	const nextAttemptAt = toSecond(next);
	const set = {
		state: "retrying",
		nextAttemptAt,
		lastOutcome: outcome.kind,
		lastError: reason,
		leaseOwner: null,
		leaseExpiresAt: null,
		callStartedAt: null,
		ambiguousSince: ambiguousSince === null ? null : new Date(ambiguousSince),
		ambiguousProvider: ambiguous ? provider : row.ambiguousProvider,
		updatedAt: new Date(now),
	};
	const fenced = await db.update(outboundDelivery).set(set)
		.where(and(eq(outboundDelivery.jobId, ctx.jobId), eq(outboundDelivery.leaseOwner, lease.owner)))
		.returning({ jobId: outboundDelivery.jobId });
	if (!fenced.length) return { state: "lost" };
	await db.update(outboundJobs).set({ status: "retrying", error: reason, updatedAt: new Date(now) })
		.where(and(eq(outboundJobs.id, ctx.jobId), eq(outboundJobs.status, "sending")));
	await wake(env, ctx, nextAttemptAt);
	return { state: "retrying", nextAttemptAt, reason };
}

/** Queues the wake-up for a retry. A lost wake-up is found again by the delivery sweep. */
async function wake(env: CloudflareEnv, ctx: Context, at: Date): Promise<void> {
	try {
		const delaySeconds = Math.max(1, Math.ceil((at.getTime() - Date.now()) / 1000));
		await env.OUTBOUND_QUEUE.send({ kind: "email.scheduled", jobId: ctx.jobId, messageId: ctx.messageId, scheduledAt: at.toISOString() }, { delaySeconds });
	} catch (error) {
		console.error("Outbound retry wake-up not queued; the delivery sweep will pick the job up", error);
	}
}

/** What the sender sees about a message still on its way (send-status, the composer's notice). */
export type DeliveryView = {
	state: "retrying" | "sending" | "unconfirmed" | "failed" | "sent";
	reason: string | null;
	attempts: number;
	nextAttemptAt: string | null;
	deadlineAt: string | null;
	provider: string | null;
};

export async function getDeliveryView(env: CloudflareEnv, messageId: string): Promise<DeliveryView | null> {
	const [row] = await getDb(env).select().from(outboundDelivery).where(eq(outboundDelivery.messageId, messageId)).limit(1);
	if (!row || row.state === "pending") return null;
	return {
		state: row.state as DeliveryView["state"],
		reason: row.lastError,
		attempts: row.attempts,
		nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
		deadlineAt: row.deadlineAt?.toISOString() ?? null,
		provider: row.provider,
	};
}

/**
 * Takes over a job whose lease ran out (a worker crashed mid-send). One conditional update decides which sweeper wins.
 * A job claimed before this table existed has no row: it counts as having called the provider (we cannot know).
 * Returns the new lease and whether the lost attempt may have reached the provider.
 */
export async function reclaimExpiredLease(db: Db, jobId: string, messageId: string, jobUpdatedAt: Date, now = new Date()): Promise<{ lease: Lease; callStarted: boolean; provider: string | null } | null> {
	await db.insert(outboundDelivery).values({
		jobId,
		messageId,
		state: "sending",
		leaseOwner: "unknown",
		leaseExpiresAt: new Date(jobUpdatedAt.getTime() + LEASE_MS),
		callStartedAt: jobUpdatedAt,
		updatedAt: now,
	}).onConflictDoNothing();
	const owner = crypto.randomUUID();
	const taken = await db
		.update(outboundDelivery)
		.set({ leaseOwner: owner, leaseExpiresAt: new Date(now.getTime() + LEASE_MS), updatedAt: now })
		.where(and(eq(outboundDelivery.jobId, jobId), eq(outboundDelivery.state, "sending"), lt(outboundDelivery.leaseExpiresAt, now)))
		.returning({ callStartedAt: outboundDelivery.callStartedAt, provider: outboundDelivery.provider });
	if (!taken.length) return null;
	return { lease: { jobId, messageId, owner }, callStarted: !!taken[0].callStartedAt, provider: taken[0].provider };
}
