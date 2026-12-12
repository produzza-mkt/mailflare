export type MailboxAutoReplyInput = {
	mailboxId: string;
	userId: string;
	deliveredAddress: string;
	fromAddress: string;
	/** The SMTP MAIL FROM address; empty or "<>" marks a bounce. */
	envelopeFrom?: string | null;
	incomingMessageId?: string | null;
	headers?: Record<string, string>;
	/** The receiving side's DMARC verdict, when it gave one; a failed one gets no reply (the sender is forged). */
	dmarc?: "pass" | "fail";
};
