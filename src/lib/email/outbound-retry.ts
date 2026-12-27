import { and, eq, exists, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import type { SessionUser } from "@/lib/auth/types";
import { loadMessageAttachmentRefs } from "@/lib/email/attachments";
import { isOthersDraft } from "@/lib/email/draft-access";
import { readOutboundFailure } from "@/lib/email/outbound-failure";
import { deliverEmail, deliveryFromJob } from "@/lib/email/send";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { getMessageWithAccess } from "@/lib/mailboxes/access";

/** Reuse the original message and job, including its provider idempotency key. */
export async function retryFailedOutbound(env: CloudflareEnv, user: SessionUser, messageId: string, version: string) {
	const db = getDb(env);
	const found = await getMessageWithAccess(db, user, messageId);
	if (!found?.access.canRead || isOthersDraft(found.message, user.id)) return "not-found";
	const { message, access } = found;
	if (message.userId !== user.id || !access.canSendOnBehalf) return "forbidden";
	if (message.direction !== "outbound" || message.status !== "failed" || message.providerMessageId) return "conflict";

	const jobs = await db.select().from(outboundJobs).where(eq(outboundJobs.messageId, messageId)).limit(2);
	const [job] = jobs;
	if (jobs.length !== 1 || !job || job.userId !== user.id || job.status !== "failed" || !job.error) return "conflict";
	const failure = readOutboundFailure(job.error, job.id);
	if (!failure.retrySafe || failure.version !== version) return "conflict";

	const delivery = deliveryFromJob(job.id, messageId, job.payload);
	if (delivery.input.userId !== user.id || delivery.mailboxId !== access.mailbox.id || delivery.from !== message.fromAddr) return "conflict";
	const sender = await getAuthorizedSenderAddress(env, { userId: user.id, mailboxId: delivery.mailboxId, from: delivery.from });
	if (sender.fromAddr !== delivery.from) return "forbidden";
	delivery.attachments = await loadMessageAttachmentRefs(env, messageId);

	// Match the exact failure the user saw. Concurrent clicks and replays cannot
	// claim it again, even if the first retry has already failed with the same error.
	const claimed = await db.update(outboundJobs)
		.set({ status: "sending", updatedAt: new Date() })
		.where(and(
			eq(outboundJobs.id, job.id),
			eq(outboundJobs.status, "failed"),
			eq(outboundJobs.error, job.error),
			eq(outboundJobs.messageId, messageId),
			exists(db.select({ id: messages.id }).from(messages).where(and(
				eq(messages.id, messageId),
				eq(messages.status, "failed"),
				isNull(messages.providerMessageId),
			))),
		))
		.returning({ id: outboundJobs.id });
	if (!claimed.length) return "conflict";

	await deliverEmail(env, delivery);
	return "sent";
}
