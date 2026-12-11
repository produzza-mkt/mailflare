import { and, eq, isNull, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundDelivery, outboundJobs } from "@/db/schema";
import { LEASE_MS, reclaimExpiredLease, recordFailedAttempt } from "@/lib/email/outbound-delivery";
import { processOutboundQueue } from "@/lib/email/send";

/*
 * Fork (docs/outbound-delivery.md): the delivery sweep, run at start and on every scheduler tick in each tenant's own
 * runtime (so one tenant's stuck jobs never hold up another's). It finds three kinds of job nobody is working on:
 *
 * 1. `sending` whose lease ran out: the worker crashed mid-send. Taken over under the ambiguity rule: if the provider
 *    was never called it is retried; if it may have been, only a provider that deduplicates (Resend) is asked again.
 * 2. `retrying` past its time by a minute: its queue wake-up was lost.
 * 3. `queued` and due for a while with no claim: a crash between storing an immediate send and claiming it, or a
 *    scheduled send whose queue retries ran out before the claim.
 */

/** Jobs looked at per kind and run: bounded, so a backlog drains over several ticks instead of one long run. */
const BATCH = 25;
const LOST_WAKE_MS = 60_000;
const UNCLAIMED_IMMEDIATE_MS = 2 * 60_000;
const UNCLAIMED_SCHEDULED_MS = 5 * 60_000;

export type SweepResult = { reclaimed: number; resumed: number; kicked: number };

export async function sweepOutboundDeliveries(env: CloudflareEnv, now = new Date()): Promise<SweepResult> {
	const db = getDb(env);
	const result: SweepResult = { reclaimed: 0, resumed: 0, kicked: 0 };

	const stale = await db
		.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, userId: outboundJobs.userId, updatedAt: outboundJobs.updatedAt })
		.from(outboundJobs)
		.leftJoin(outboundDelivery, eq(outboundDelivery.jobId, outboundJobs.id))
		.where(and(
			eq(outboundJobs.status, "sending"),
			or(
				lt(outboundDelivery.leaseExpiresAt, now),
				and(isNull(outboundDelivery.jobId), lt(outboundJobs.updatedAt, new Date(now.getTime() - LEASE_MS))),
			),
		))
		.limit(BATCH);
	for (const job of stale) {
		if (!job.messageId) continue;
		try {
			const taken = await reclaimExpiredLease(db, job.id, job.messageId, job.updatedAt, now);
			if (!taken) continue;
			const ctx = { userId: job.userId, messageId: job.messageId, jobId: job.id };
			const outcome = taken.callStarted
				? { kind: "ambiguous" as const, reason: "The sending attempt was interrupted after the sending service was called" }
				: { kind: "temporary" as const, reason: "The sending attempt was interrupted before the sending service was called", scope: "outage" as const };
			const ended = await recordFailedAttempt(env, taken.lease, ctx, outcome, taken.provider, { now: now.getTime() });
			console.warn(`Outbound job ${job.id}: lease expired, taken over (${ended.state})`);
			result.reclaimed += 1;
		} catch (error) {
			console.error(`Outbound job ${job.id}: taking over the expired lease failed`, error);
		}
	}

	const lost = await db
		.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, nextAttemptAt: outboundDelivery.nextAttemptAt, rowJob: outboundDelivery.jobId })
		.from(outboundJobs)
		.leftJoin(outboundDelivery, eq(outboundDelivery.jobId, outboundJobs.id))
		.where(and(
			eq(outboundJobs.status, "retrying"),
			or(lt(outboundDelivery.nextAttemptAt, new Date(now.getTime() - LOST_WAKE_MS)), isNull(outboundDelivery.nextAttemptAt)),
		))
		.limit(BATCH);
	for (const job of lost) {
		if (!job.messageId) continue;
		try {
			let due = job.nextAttemptAt;
			if (!due) {
				// A retrying job without its schedule (restored from a backup): due now.
				due = new Date(Math.floor(now.getTime() / 1000) * 1000);
				const set = { state: "retrying", nextAttemptAt: due, updatedAt: now };
				await db.insert(outboundDelivery).values({ jobId: job.id, messageId: job.messageId, ...set }).onConflictDoUpdate({ target: outboundDelivery.jobId, set });
			}
			await processOutboundQueue(env, { kind: "email.scheduled", jobId: job.id, messageId: job.messageId, scheduledAt: due.toISOString() });
			result.resumed += 1;
		} catch (error) {
			console.error(`Outbound job ${job.id}: resuming the retry failed`, error);
		}
	}

	const unclaimed = await db
		.select({ id: outboundJobs.id, messageId: outboundJobs.messageId, scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(and(
			eq(outboundJobs.status, "queued"),
			or(
				and(isNull(outboundJobs.scheduledAt), lt(outboundJobs.createdAt, new Date(now.getTime() - UNCLAIMED_IMMEDIATE_MS))),
				lt(outboundJobs.scheduledAt, new Date(now.getTime() - UNCLAIMED_SCHEDULED_MS)),
			),
		))
		.limit(BATCH);
	for (const job of unclaimed) {
		if (!job.messageId) continue;
		try {
			await processOutboundQueue(env, { kind: "email.scheduled", jobId: job.id, messageId: job.messageId, scheduledAt: (job.scheduledAt ?? now).toISOString() });
			result.kicked += 1;
		} catch (error) {
			console.error(`Outbound job ${job.id}: starting the unclaimed job failed`, error);
		}
	}
	return result;
}
