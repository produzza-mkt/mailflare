import { and, asc, eq, inArray } from "drizzle-orm";
import { messages } from "@/db/schema";
import { draftsVisibleTo } from "@/lib/email/draft-access";
import { normalizeMessageId, parseMessageIdList } from "@/lib/email/threading";
import type { JmapContext } from "./types";

export async function resolveReplyDraftThread(
	ctx: JmapContext,
	mailboxId: string,
	inReplyTo: string | null,
	references: string | null,
): Promise<string | null> {
	const ancestors = parseMessageIdList(references);
	const parentId = normalizeMessageId(inReplyTo);
	// Keep the explicit parent, root and newest ancestors within the D1 bind limit.
	const ids = new Set([parentId, ancestors[0], ...ancestors.slice(1).slice(-38)].filter((id): id is string => !!id));
	if (ids.size === 0) return null;
	const variants = Array.from(ids).flatMap((id) => [id, `<${id}>`]);
	const [parent] = await ctx.db
		.select({ id: messages.id, threadId: messages.threadId })
		.from(messages)
		.where(and(eq(messages.mailboxId, mailboxId), inArray(messages.providerMessageId, variants), draftsVisibleTo(ctx.auth.userId)))
		.orderBy(asc(messages.createdAt), asc(messages.id))
		.limit(1);
	return parent ? parent.threadId ?? parent.id : null;
}
