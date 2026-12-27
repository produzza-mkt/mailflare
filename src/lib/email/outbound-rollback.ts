import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { messages, outboundJobs } from "@/db/schema";
import { deleteMessageWithObjects } from "@/lib/email/message-cleanup";

/** A publish can throw after the queue received it. Only remove a job that has not been claimed. */
export async function rollbackUnqueuedOutbound(env: CloudflareEnv, messageId: string, jobId: string, inserted: boolean): Promise<boolean> {
	const db = getDb(env);
	const removed = await db.delete(outboundJobs)
		.where(and(eq(outboundJobs.id, jobId), eq(outboundJobs.status, "queued")))
		.returning({ id: outboundJobs.id });
	if (!removed.length) {
		if (inserted) return false;
		const [job] = await db.select({ id: outboundJobs.id }).from(outboundJobs).where(eq(outboundJobs.id, jobId)).limit(1);
		if (job) return false;
	}
	try {
		await deleteMessageWithObjects(env, db, messageId, null);
	} catch (error) {
		console.error("Outbound attachment cleanup failed", { messageId, jobId, error });
		// The queue can no longer deliver this message. Remove the queued row even if storage is down.
		await db.delete(messages).where(and(eq(messages.id, messageId), eq(messages.status, "queued")));
	}
	return true;
}
