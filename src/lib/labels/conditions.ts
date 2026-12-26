import { and, inArray, notInArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { conversationLabels, folders, messages } from "@/db/schema";

/**
 * Selects `columns` for every message whose conversation carries a label of its
 * own mailbox. A conversation is keyed by its thread id, or by the message id
 * when it was never threaded, so each is a branch of its own. A message filed in
 * the folder itself (IMAP, JMAP and the "move to folder" action only write
 * `messages.folder_id`) carries the label too: the last branch reads each folder
 * as if it were a label row, so `columns` and `labelFilter` apply to it unchanged.
 *
 * The query starts from the labels and looks their messages up, so its cost
 * follows the number of labelled conversations, not the size of the mailbox.
 * CROSS JOIN keeps SQLite from reversing that order, and the thread branch is
 * covered by `messages_thread_idx`, the folder branch by `messages_folder_idx`.
 */
export function labelledMessages(columns: SQL, labelFilter?: SQL, union: SQL = sql`UNION ALL`): SQL {
	const filed = sql`(SELECT ${folders.id} AS folder_id, ${folders.mailboxId} AS mailbox_id FROM ${folders}) AS conversation_labels`;
	const branch = (match: SQL, source: SQL = sql`${conversationLabels}`) => sql`SELECT ${columns} FROM ${source} CROSS JOIN ${messages} WHERE ${messages.mailboxId} = ${conversationLabels.mailboxId} AND ${match}${labelFilter ? sql` AND ${labelFilter}` : sql``}`;
	return sql`${branch(sql`${messages.threadId} = ${conversationLabels.threadKey}`)} ${union} ${branch(sql`${messages.id} = ${conversationLabels.threadKey}`)} ${union} ${branch(sql`${messages.folderId} = ${conversationLabels.folderId}`, filed)}`;
}

const conversationHasLabel = (labelFilter: SQL): SQL => inArray(messages.id, sql`(${labelledMessages(sql`${messages.id}`, labelFilter)})`);

export const hasLabelId = (labelId: string) => conversationHasLabel(sql`${conversationLabels.folderId} = ${labelId}`);

/**
 * What a label shows: all mail that carries it, wherever it is filed, except what was thrown out or never sent. The
 * list, the reader's arrows and the sidebar badge share this, so the badge never counts mail the list hides.
 */
export const LABEL_HIDDEN_STATUSES = ["trash", "spam", "draft", "template"];

export const inLabelView = () => notInArray(messages.status, LABEL_HIDDEN_STATUSES);

export const labelViewCondition = (labelId: string): SQL => and(hasLabelId(labelId), inLabelView())!;

/** `label:name` in search: names match without regard to case. */
export const hasLabelNamed = (name: string) =>
	conversationHasLabel(sql`${conversationLabels.folderId} IN (SELECT ${folders.id} FROM ${folders} WHERE lower(${folders.name}) = ${name.toLowerCase()})`);
