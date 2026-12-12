export type MailboxAutoReplyInput = {
	mailboxId: string;
	userId: string;
	deliveredAddress: string;
	fromAddress: string;
	/** The SMTP MAIL FROM address; empty or "<>" marks a bounce. */
	envelopeFrom?: string | null;
	incomingMessageId?: string | null;
	headers?: Record<string, string>;
	/** The receiving side's DMARC verdict, when it gave one. Only mail with an approved authentication gets a reply. */
	dmarc?: "pass" | "fail";
	/** The receiving side's SPF verdict; counts only when there is no DMARC verdict and the envelope sender is aligned. */
	spf?: "pass" | "fail";
};
