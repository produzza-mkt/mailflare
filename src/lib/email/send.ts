import { isNodeRuntime } from "@/lib/runtime";
import { and, eq, isNotNull } from "drizzle-orm";
import { getDb } from "@/db";
import { conversationNotes, mailboxes, messages, outboundJobs } from "@/db/schema";
import { newId } from "@/lib/ids";
import { buildSnippet } from "@/lib/email/parse";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { upsertContactsFromAddresses } from "@/lib/contacts/service";
import { getAuthorizedSenderAddress } from "@/lib/email/sender";
import { getEmailAddress, getEmailAddressList, joinEmailAddressList, splitEmailAddressList } from "@/lib/email/address";
import { formatMessageIdHeader, normalizeMessageId, parseMessageIdList } from "@/lib/email/threading";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { hydrateOutboundAttachmentContents, loadMessageAttachmentRefs, storeMessageAttachments, validateAttachments } from "@/lib/email/attachments";
import type { AttachmentContent } from "@/lib/email/attachment-types";
import { getOutboundAttachmentMaxMb } from "@/lib/email/attachment-policy";
import { getOutboundProviderConfig, sendThroughProvider } from "@/lib/email/outbound-provider";
import { prepareOutboundAttachments } from "@/lib/email/cloud-attachment-utils";
import { ensureTrackingToken, getTrackingHostForSender } from "@/lib/tracking/open-tracking";
import { setFollowUp } from "@/lib/follow-ups/service";
import { buildTrackingPixelUrl, injectTrackingPixel, resolveTrackingOrigin } from "@/lib/tracking/open-tracking-utils";
import { getComposePreferences } from "@/lib/compose/preferences";
import { getMailboxDomainAddresses } from "@/lib/mailboxes/domain-addresses";
import { assertNoSuppressedRecipients, dropSuppressedRecipients } from "@/lib/deliverability/suppression";
import { classifyProviderError, type ProviderOutcome } from "@/lib/email/outbound-outcome";
import { getSesTenantSettings } from "@/lib/aws/ses-tenant";
import { takeSendingSlot } from "@/lib/email/outbound-ceiling";
import { chooseProviders, getFallbackConfig, noteBreakerFailure, noteBreakerSuccess } from "@/lib/email/outbound-failover";
import { noteAttemptOutcome, noteResendQuotaHeaders, recordUsage } from "@/lib/email/outbound-usage";
import { claimDeliveryJob, finalizeDelivery, getDeliveryRow, noteProviderCall, recordAccepted, recordFailedAttempt, type Lease } from "@/lib/email/outbound-delivery";

export type SendEmailInput = {
	userId: string;
	from: string;
	/** One header-style list or an array; each entry may carry a display name. */
	to: string | string[];
	cc?: string | string[];
	bcc?: string | string[];
	subject: string;
	html?: string;
	text?: string;
	headers?: Record<string, string>;
	/** Message-ID of the message being replied to, with or without angle brackets. */
	inReplyTo?: string | null;
	/** References chain, as a header string or a list of Message-IDs. */
	references?: string | string[] | null;
	/** Conversation to file the sent copy under; defaults to its own Message-ID. */
	threadId?: string | null;
	mailboxId: string;
	attachments?: AttachmentContent[];
	/** The sender's interface language, for text Mailflare adds to the message (such as the large-file note). */
	locale?: string;
	/** Future delivery time. Values at or before the current time send immediately. */
	scheduledAt?: string | Date;
	/** Hold the send for the user's undo window (via the scheduled queue) so they can cancel it. */
	undoSend?: boolean;
	/** Add a read-receipt pixel to the HTML part (the stored Sent copy stays without it). */
	trackOpens?: boolean;
	/** Bring the thread back to the inbox after this many days unless a reply arrives. */
	followUpDays?: number;
	publicOrigin?: string;
	/** An automatic reply: its recipient is whoever wrote in, so it earns no "previously emailed" trust. */
	automatic?: boolean;
};

/** How long a send started from the composer waits before it is delivered. */
const MAX_RECIPIENTS = 50;
const MAX_QUEUE_DELAY_SECONDS = 24 * 60 * 60;

type PreparedDelivery = {
	input: SendEmailInput;
	messageId: string;
	jobId: string;
	from: string;
	mailboxId: string;
	to: string[];
	cc: string[];
	bcc: string[];
	headers: Record<string, string>;
	attachments: AttachmentContent[];
};

function toRecipientList(value: string | string[] | undefined): string[] {
	// Fork rc2 (M5): every entry is split too, so an entry holding a list counts (and is capped) as its addresses.
	const entries = (Array.isArray(value) ? value : [value]).flatMap((entry) => splitEmailAddressList(entry));
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of entries) {
		const [address] = getEmailAddressList(entry);
		if (!address || seen.has(address)) continue;
		seen.add(address);
		result.push(entry.trim());
	}
	return result;
}

export async function sendEmail(
	env: CloudflareEnv,
	input: SendEmailInput,
): Promise<{ messageId: string; scheduled?: boolean; undoSeconds?: number; undoRemainingMs?: number; scheduledAt?: string } & DeliveryNote> {
	const db = getDb(env);
	const sender = await getAuthorizedSenderAddress(env, input);
	const attachments = input.attachments ?? [];
	const maxAttachmentMb = await getOutboundAttachmentMaxMb(env);
	validateAttachments(attachments, maxAttachmentMb);
	if (input.subject.length > 998) throw new Error("Subject exceeds Cloudflare's 998-character limit");

	const to = toRecipientList(input.to);
	const cc = toRecipientList(input.cc);
	const bcc = toRecipientList(input.bcc);
	if (to.length === 0) throw new Error("At least one recipient is required");
	if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) {
		throw new Error(`A message can have at most ${MAX_RECIPIENTS} recipients`);
	}
	// Before anything is stored: a refused send leaves no draft, contact or job behind.
	await assertNoSuppressedRecipients(env, sender.fromAddr, [...to, ...cc, ...bcc]);
	// Fork (docs/outbound-delivery.md): the hourly sending ceiling, per account and per tenant.
	const jobId = newId("job");
	await takeSendingSlot(env, input.userId, jobId, to.length + cc.length + bcc.length, Date.now(), { automatic: input.automatic });
	if (!input.automatic) await upsertContactsFromAddresses(env, input.userId, [...to, ...cc, ...bcc], "outbound");

	const inReplyTo = normalizeMessageId(input.inReplyTo);
	const references = Array.isArray(input.references)
		? input.references.map((id) => normalizeMessageId(id)).filter((id): id is string => !!id)
		: parseMessageIdList(input.references);
	const headers: Record<string, string> = { ...input.headers };
	if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
	if (references.length > 0) headers.References = formatMessageIdHeader(references);
	if (new TextEncoder().encode(Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join("")).byteLength > 16 * 1024) {
		throw new Error("Headers exceed Cloudflare's 16 KB limit");
	}

	const messageId = newId("msg");
	const requestedSchedule = input.scheduledAt ? new Date(input.scheduledAt) : null;
	const userScheduledAt = requestedSchedule && requestedSchedule.getTime() > Date.now()
		? requestedSchedule
		: null;
	// An explicit schedule wins; otherwise an undoable send waits out the user's undo window.
	const undoSeconds = !userScheduledAt && input.undoSend ? (await getComposePreferences(env, input.userId)).undoSendSeconds : 0;
	const scheduledAt = userScheduledAt ?? (undoSeconds > 0 ? new Date(Date.now() + undoSeconds * 1000) : null);
	const snippet = buildSnippet(input.text ?? null, input.html ?? null);
	const toAddr = joinEmailAddressList(to);

	await db.insert(messages).values({
		id: messageId,
		userId: input.userId,
		mailboxId: sender.mailboxId,
		direction: "outbound",
		fromAddr: sender.fromAddr,
		toAddr,
		ccAddr: cc.length ? joinEmailAddressList(cc) : null,
		bccAddr: bcc.length ? joinEmailAddressList(bcc) : null,
		subject: input.subject,
		snippet,
		textBody: input.text ?? null,
		htmlBody: input.html ?? null,
		status: "queued",
		read: true,
		threadId: input.threadId ?? null,
		inReplyTo,
		references: references.length ? references.join(" ") : null,
	});
	try {
		const stored = await storeMessageAttachments(env, messageId, attachments, { validate: false });
		stored.forEach((attachment, index) => {
			attachments[index].storageId = attachment.id;
			attachments[index].r2Key = attachment.r2Key;
			attachments[index].size = attachment.size;
		});
	} catch (error) {
		await db.delete(messages).where(eq(messages.id, messageId));
		throw error;
	}

	await db.insert(outboundJobs).values({
		id: jobId,
		userId: input.userId,
		messageId,
		status: "queued",
		payload: JSON.stringify({
			...input,
			from: sender.fromAddr,
			to,
			cc,
			bcc,
			mailboxId: sender.mailboxId,
			attachments: attachments.map(({ content: _content, ...attachment }) => attachment),
		}),
		scheduledAt,
	});

	const delivery: PreparedDelivery = {
		input: { ...input, attachments: undefined },
		messageId,
		jobId,
		from: sender.fromAddr,
		mailboxId: sender.mailboxId,
		to,
		cc,
		bcc,
		headers,
		attachments,
	};
	if (scheduledAt) {
		await enqueueScheduledDelivery(env, delivery, scheduledAt);
		if (userScheduledAt) {
			return { messageId, scheduled: true, scheduledAt: scheduledAt.toISOString() };
		}
		// Send the window as a duration: client and server clocks need not agree.
		return {
			messageId,
			scheduled: true,
			undoSeconds,
			undoRemainingMs: Math.max(0, scheduledAt.getTime() - Date.now()),
		};
	}

	// Fork (docs/outbound-delivery.md): the immediate send claims its job with a lease like the queue does, so a crash
	// mid-send is found by the delivery sweep. A temporary provider failure is not an error for the caller: the message
	// is accepted for delivery and retried (a caller that sent it again would duplicate it).
	// Fork (drain): during a shutdown the job is not claimed; it stays queued and goes out after the restart. A claim
	// already under way is handed to the queue, so the shutdown waits for it.
	if (outboundDraining(env)) {
		await deferForDrain(env, jobId, messageId, new Date());
		return { messageId, retrying: true };
	}
	const result = await holdForDrain(env, (async () => {
		const lease = await claimDeliveryJob(db, jobId, messageId, { from: ["queued"] });
		return lease ? deliverEmail(env, delivery, lease) : null;
	})());
	if (!result) return { messageId, retrying: true };
	return { messageId, ...noteOf(result) };
}

/**
 * Fork (drain, docs/outbound-delivery.md): the self-hosted outbound queue says when the server is shutting down
 * (`stopping`) and waits for the claimed sends handed to it (`hold`). The Workers queue has neither, and never drains.
 */
type DrainableQueue = { stopping?: boolean; hold?: (work: Promise<unknown>) => void };
const drainableQueue = (env: CloudflareEnv) => env.OUTBOUND_QUEUE as unknown as DrainableQueue | undefined;
const outboundDraining = (env: CloudflareEnv) => drainableQueue(env)?.stopping === true;
function holdForDrain<T>(env: CloudflareEnv, work: Promise<T>): Promise<T> {
	drainableQueue(env)?.hold?.(work);
	return work;
}

/** Fork (drain): the job is left as it is, and its wake-up waits in the queue for the next boot; the sweep is the fallback. */
async function deferForDrain(env: CloudflareEnv, jobId: string, messageId: string, at: Date): Promise<void> {
	console.warn(`Outbound job ${jobId}: shutting down, left for the next boot`);
	try {
		await enqueueOutboundJob(env, jobId, messageId, at);
	} catch (error) {
		console.error(`Outbound job ${jobId}: its wake-up could not be queued for the next boot; the delivery sweep will start it`, error);
	}
}

/** Fork: a send accepted for delivery that has not reached the provider yet, or whose outcome is unknown. */
export type DeliveryNote = { retrying?: boolean; unconfirmed?: boolean; deliveryNote?: string };
type DeliveryResult = { retrying?: boolean; unconfirmed?: boolean; reason?: string };
const noteOf = (result: DeliveryResult): DeliveryNote => ({
	...(result.retrying ? { retrying: true } : {}),
	...(result.unconfirmed ? { unconfirmed: true } : {}),
	...(result.reason ? { deliveryNote: result.reason } : {}),
});

/** A Message-ID for the first attempt; every retry sends the same one (stored in outbound_delivery). */
function mintRfcMessageId(from: string): string {
	const domain = getEmailAddress(from).split("@")[1] || "mailflare.local";
	return `<${crypto.randomUUID()}@${domain}>`;
}

/**
 * Where our own Message-ID goes: Resend (so a retry sends the same body under its idempotency key), an SMTP relay,
 * and SES (which replaces it, but keeps it for the record). Cloudflare refuses a custom one.
 */
function sendsOwnMessageId(env: CloudflareEnv, provider: string): boolean {
	if (provider === "resend" || provider === "ses") return true;
	return provider === "cloudflare" && (env.EMAIL as unknown as { kind?: string } | undefined)?.kind === "smtp";
}

/** How far a failed send got: the provider took the message and something after it failed, or the provider refused it. */
export type DeliveryFailure = { providerAccepted: true; messageId: string } | { providerAccepted: false; final: boolean };
const deliveryFailures = new WeakMap<object, DeliveryFailure>();

/** What an error thrown by `sendEmail` says about the provider; null when the send failed before reaching it. */
export function deliveryFailureOf(error: unknown): DeliveryFailure | null {
	return error && typeof error === "object" ? (deliveryFailures.get(error) ?? null) : null;
}

function noteDeliveryFailure(error: unknown, failure: DeliveryFailure | null): void {
	if (failure && error && typeof error === "object") deliveryFailures.set(error, failure);
}

async function deliverEmail(env: CloudflareEnv, delivery: PreparedDelivery, lease: Lease, options: { recheckCeiling?: boolean } = {}): Promise<DeliveryResult> {
	const { input, messageId, jobId, from, mailboxId, attachments } = delivery;
	const { headers } = delivery;
	const db = getDb(env);
	const ctx = { userId: input.userId, messageId, jobId };
	let { to, cc, bcc } = delivery;
	let accepted = false;
	let reached: DeliveryFailure | null = null;
	let carrier: string | null = null;
	try {
		// The sender address was validated at queue time; recheck that the mailbox
		// still owns it before delivery so a disabled or deleted alias — or a
		// use-all-domains change — cannot still send from it.
		const [mailbox] = await db
			.select({
				id: mailboxes.id,
				domainId: mailboxes.domainId,
				localPart: mailboxes.localPart,
				useAllDomains: mailboxes.useAllDomains,
				disabled: mailboxes.disabled,
			})
			.from(mailboxes)
			.where(eq(mailboxes.id, mailboxId))
			.limit(1);
		const fromAddress = getEmailAddress(from).toLowerCase();
		if (!mailbox || mailbox.disabled || !(await getMailboxDomainAddresses(db, mailbox)).includes(fromAddress)) {
			throw new Error("The sender address is no longer available for this mailbox");
		}
		// Nor may someone who was disabled or lost access to the mailbox since queueing it.
		await getAuthorizedSenderAddress(env, { userId: input.userId, mailboxId, from });
		// Queued sends can outlive the check in sendEmail: an address may have bounced since.
		const kept = await dropSuppressedRecipients(env, from, { to, cc, bcc });
		if (kept.dropped.length) {
			({ to, cc, bcc } = kept);
			await createAuditLog(env, {
				actorUserId: input.userId,
				mailboxId,
				messageId,
				action: "email.suppressed_recipients_dropped",
				metadata: { dropped: kept.dropped.join(", ") },
			});
			if (to.length === 0) throw new Error("All recipients are on the suppression list");
		}
		const toAddr = joinEmailAddressList(to);
		// Fork rc2 (M6): a message that waited (scheduled, undo window) took its slot back then; the hourly ceiling is
		// checked again now, with the slot moved to this hour. A refusal fails the message like any pre-send failure.
		if (options.recheckCeiling) await takeSendingSlot(env, input.userId, jobId, to.length + cc.length + bcc.length, Date.now(), { renew: true, automatic: input.automatic });
		const primary = await getOutboundProviderConfig(env, from);
		// Fork (docs/outbound-delivery.md): the primary, or the domain's secondary while the primary is kept out; a job
		// that had an ambiguous attempt stays on that provider.
		const pinned = (await getDeliveryRow(db, jobId))?.ambiguousProvider ?? null;
		const candidates = await chooseProviders(env, primary, await getFallbackConfig(env, from, primary.provider), pinned);
		// Files past the provider and Gmail-safe encoded budget go out as download cards; the admin's
		// outgoing limit still applies. Only files that can still be attached are read into memory.
		const hydrated = await hydrateOutboundAttachmentContents(env, attachments);
		let outcome: ProviderOutcome = { kind: "ambiguous", reason: "No provider was tried" };
		let providerError: unknown = null;
		let response: { messageId: string } = { messageId: "" };
		// The primary's temporary refusal, kept when the secondary then refuses for good (say its DNS broke): the
		// message waits for the primary rather than failing.
		let primaryRefusal: { outcome: ProviderOutcome; error: unknown; provider: string } | null = null;
		for (const [index, provider] of candidates.entries()) {
			const prepared = await prepareOutboundAttachments(env, provider.provider, hydrated, {
				subject: input.subject,
				html: input.html,
				text: input.text,
				headers,
				publicOrigin: input.publicOrigin,
				locale: input.locale,
			});
			if (index === 0 && (prepared.text !== input.text || prepared.html !== input.html)) {
				await db.update(messages).set({ textBody: prepared.text ?? null, htmlBody: prepared.html ?? null }).where(eq(messages.id, messageId));
			}
			const html = input.trackOpens && prepared.html ? await withTrackingPixel(env, messageId, from, prepared.html, input.publicOrigin) : prepared.html;
			// Read before the call: a bad SES setting fails the message plainly rather than as a provider error.
			const sesOptions = provider.provider === "ses" ? getSesTenantSettings(env) : undefined;
			// Mark the call under our lease, then classify whatever the provider says.
			const call = await noteProviderCall(env, lease, provider.provider, () => mintRfcMessageId(from));
			if (!call) {
				console.error(`Outbound job ${jobId}: lease lost before the provider call; another worker has it`);
				return { retrying: true };
			}
			carrier = provider.provider;
			const sendHeaders = sendsOwnMessageId(env, provider.provider) ? { ...headers, "Message-ID": call.rfcMessageId } : headers;
			providerError = null;
			try {
				response = await sendThroughProvider(
					env,
					provider,
					{
						from,
						to,
						cc,
						bcc,
						subject: input.subject,
						headers: sendHeaders,
						html,
						text: prepared.text,
						attachments: prepared.attachments.map((attachment) => ({
							filename: attachment.filename,
							type: attachment.type,
							content: attachment.content!,
							disposition: attachment.disposition === "inline" && attachment.contentId ? "inline" : "attachment",
							contentId: attachment.contentId,
						})),
					},
					jobId,
					{ onResendResponse: (responseHeaders) => void noteResendQuotaHeaders(env, responseHeaders), ses: sesOptions },
				);
				outcome = { kind: "accepted", messageId: response.messageId };
			} catch (error) {
				providerError = error;
				outcome = classifyProviderError(error);
			}
			if (outcome.kind === "accepted") {
				await noteBreakerSuccess(env, provider.provider).catch((error) => console.error("Breaker update failed", error));
				break;
			}
			await noteAttemptOutcome(env, provider.provider, outcome);
			// Only a certain non-acceptance moves on to the next provider.
			if (outcome.kind === "permanent" && primaryRefusal) {
				console.error(`Outbound job ${jobId}: secondary ${provider.provider} refused for good (${outcome.reason}); waiting for ${primaryRefusal.provider}`);
				({ outcome, error: providerError, provider: carrier } = primaryRefusal);
				break;
			}
			if (outcome.kind !== "temporary") break;
			primaryRefusal ??= { outcome, error: providerError, provider: provider.provider };
			await noteBreakerFailure(env, provider.provider, outcome).catch((error) => console.error("Breaker update failed", error));
			if (index < candidates.length - 1) console.warn(`Outbound job ${jobId}: ${provider.provider} refused for now (${outcome.reason}); trying ${candidates[index + 1].provider}`);
		}
		if (outcome.kind !== "accepted") {
			const result = await recordFailedAttempt(env, lease, ctx, outcome, carrier);
			if (result.state === "retrying") {
				console.warn(`Outbound job ${jobId}: ${outcome.kind} provider failure, retrying at ${result.nextAttemptAt.toISOString()}: ${result.reason}`);
				return { retrying: true, reason: result.reason };
			}
			if (result.state === "lost") return { retrying: true };
			if (result.state === "unconfirmed") return { unconfirmed: true, reason: result.reason };
			const failure = providerError instanceof Error ? providerError : new Error(result.reason);
			noteDeliveryFailure(failure, { providerAccepted: false, final: outcome.kind === "permanent" });
			throw Object.assign(failure, { deliveryRecorded: true });
		}
		reached = { providerAccepted: true, messageId };
		accepted = true;
		const carried = carrier ?? primary.provider;
		await recordAccepted(db, jobId, carried).catch((error) => console.error("Recording the accepted send failed", error));
		await recordUsage(env, carried, to.length + cc.length + bcc.length);

		// A fresh message starts its own conversation; Cloudflare's Message-ID is what
		// any reply will name in In-Reply-To, so key the thread by it.
		const threadId = input.threadId ?? normalizeMessageId(response.messageId) ?? messageId;
		await db
			.update(messages)
			.set({
				status: "sent",
				providerMessageId: response.messageId,
				threadId,
			})
			.where(eq(messages.id, messageId));
		// Notes taken while the message waited in the queue keyed its conversation by
		// the message id; move them onto the thread key the send just established.
		if (threadId !== messageId) {
			await db
				.update(conversationNotes)
				.set({ threadKey: threadId })
				.where(and(eq(conversationNotes.mailboxId, mailboxId), eq(conversationNotes.threadKey, messageId)));
		}
		await db.update(outboundJobs).set({ status: "sent", updatedAt: new Date() }).where(eq(outboundJobs.id, jobId));
		if (input.followUpDays) {
			// The message is already out; a reminder that cannot be stored must not fail the send.
			await setFollowUp(env, { messageId, userId: input.userId, days: input.followUpDays }).catch((error) => console.error("Follow-up reminder skipped", error));
		}

		await dispatchWebhooks(env, input.userId, "message.outbound", {
			messageId,
			providerMessageId: response.messageId,
			to: toAddr,
			cc: cc.length ? joinEmailAddressList(cc) : undefined,
		});
		await createAuditLog(env, {
			actorUserId: input.userId,
			mailboxId,
			messageId,
			action: "email.send",
			metadata: { to: toAddr, cc: cc.length ? joinEmailAddressList(cc) : undefined, subject: input.subject },
		});
		return {};
	} catch (err) {
		if (accepted) {
			// The provider already took the message. A late bookkeeping error must not mark it failed or
			// make the caller retry (a queue or JMAP retry would send it twice), so it is only logged.
			console.error("Post-send bookkeeping failed", err);
			return {};
		}
		// A provider failure already went through recordFailedAttempt.
		if (err && typeof err === "object" && (err as { deliveryRecorded?: boolean }).deliveryRecorded) throw err;
		const error = err instanceof Error ? err.message : "Send failed";
		try {
			// Before the provider was called (sender gone, no provider set up): this attempt reached no one. An earlier
			// attempt with an unknown outcome still may have, so such a job ends unconfirmed.
			const earlier = await getDeliveryRow(db, jobId);
			await finalizeDelivery(env, lease, ctx, earlier?.ambiguousSince ? "unconfirmed" : "failed", error);
		} catch (later) {
			noteDeliveryFailure(later, reached);
			throw later;
		}
		noteDeliveryFailure(err, reached);
		throw err;
	}
}

/**
 * The sender domain's own pixel host wins over APP_URL so the pixel matches the From domain.
 * A missing origin or an unapplied migration sends the message untracked rather than failing it.
 */
async function withTrackingPixel(env: CloudflareEnv, messageId: string, from: string, html: string, publicOrigin: string | undefined): Promise<string> {
	try {
		const host = await getTrackingHostForSender(env, from);
		const origin = host ? `https://${host}` : resolveTrackingOrigin(env.APP_URL,
			// The self-hosted server takes the host from whatever the client sent, so only `APP_URL` is trusted there.
			isNodeRuntime(env) ? undefined : publicOrigin);
		if (!origin) return html;
		const token = await ensureTrackingToken(env, messageId);
		return injectTrackingPixel(html, buildTrackingPixelUrl(origin, token));
	} catch (error) {
		console.error("Read receipt skipped", error);
		return html;
	}
}

export type OutboundQueueMessage = {
	kind: "email.scheduled";
	jobId: string;
	messageId: string;
	scheduledAt: string;
};

/** Wakes the outbound queue when a job is due; runs again at the delay cap for later times. */
export async function enqueueOutboundJob(
	env: CloudflareEnv,
	jobId: string,
	messageId: string,
	scheduledAt: Date,
): Promise<void> {
	const delaySeconds = Math.min(
		MAX_QUEUE_DELAY_SECONDS,
		Math.max(1, Math.ceil((scheduledAt.getTime() - Date.now()) / 1000)),
	);
	await env.OUTBOUND_QUEUE.send(
		{
			kind: "email.scheduled",
			jobId,
			messageId,
			scheduledAt: scheduledAt.toISOString(),
		},
		{ delaySeconds },
	);
}

async function enqueueScheduledDelivery(
	env: CloudflareEnv,
	delivery: PreparedDelivery,
	scheduledAt: Date,
): Promise<void> {
	await enqueueOutboundJob(env, delivery.jobId, delivery.messageId, scheduledAt);
}

function deliveryFromJob(jobId: string, messageId: string, payload: string): PreparedDelivery {
	const input = JSON.parse(payload) as SendEmailInput;
	const to = toRecipientList(input.to);
	const cc = toRecipientList(input.cc);
	const bcc = toRecipientList(input.bcc);
	const inReplyTo = normalizeMessageId(input.inReplyTo);
	const references = Array.isArray(input.references)
		? input.references.map((id) => normalizeMessageId(id)).filter((id): id is string => !!id)
		: parseMessageIdList(input.references);
	const headers: Record<string, string> = { ...input.headers };
	if (inReplyTo) headers["In-Reply-To"] = `<${inReplyTo}>`;
	if (references.length > 0) headers.References = formatMessageIdHeader(references);
	return {
		input,
		messageId,
		jobId,
		from: input.from,
		mailboxId: input.mailboxId,
		to,
		cc,
		bcc,
		headers,
		attachments: [],
	};
}

/**
 * Sends a scheduled message before its due time. The job is claimed the same way
 * the queue consumer claims it, so send-now and the queued delivery cannot both send.
 * Returns false when the message has already left the queue.
 */
export async function sendScheduledMessageNow(env: CloudflareEnv, messageId: string): Promise<boolean> {
	const db = getDb(env);
	const [job] = await db
		.select({ id: outboundJobs.id, payload: outboundJobs.payload })
		.from(outboundJobs)
		.where(and(eq(outboundJobs.messageId, messageId), eq(outboundJobs.status, "queued"), isNotNull(outboundJobs.scheduledAt)))
		.limit(1);
	if (!job) return false;
	const delivery = deliveryFromJob(job.id, messageId, job.payload);
	// Load first: a failure here must leave the job queued so the scheduled send can retry.
	delivery.attachments = await hydrateOutboundAttachmentContents(env, await loadMessageAttachmentRefs(env, messageId));
	// Fork (drain): not during a shutdown; the message keeps its schedule.
	if (outboundDraining(env)) return false;
	return holdForDrain(env, (async () => {
		const lease = await claimDeliveryJob(db, job.id, messageId, { from: ["queued"] });
		if (!lease) return false;
		await deliverEmail(env, delivery, lease, { recheckCeiling: true });
		return true;
	})());
}

/** Wake-ups name the instant they were queued for; one naming another instant is stale (a newer one exists). */
const sameSecond = (a: Date, b: Date) => Math.abs(a.getTime() - b.getTime()) < 1000;

export async function processOutboundQueue(
	env: CloudflareEnv,
	payload: OutboundQueueMessage,
): Promise<void> {
	const db = getDb(env);
	const [job] = await db
		.select({ status: outboundJobs.status, payload: outboundJobs.payload, scheduledAt: outboundJobs.scheduledAt })
		.from(outboundJobs)
		.where(eq(outboundJobs.id, payload.jobId))
		.limit(1);
	if (!job) return;
	// Fork (docs/outbound-delivery.md): a job waiting for its next retry. outbound_delivery holds the time.
	if (job.status === "retrying") {
		const row = await getDeliveryRow(db, payload.jobId);
		const due = row?.nextAttemptAt ?? null;
		if (due && due.getTime() > Date.now()) {
			// This retry's own wake-up came early (queue delays are approximate): queue it again. Any other is stale.
			if (sameSecond(due, new Date(payload.scheduledAt))) await enqueueOutboundJob(env, payload.jobId, payload.messageId, due);
			return;
		}
		const delivery = deliveryFromJob(payload.jobId, payload.messageId, job.payload);
		delivery.attachments = await hydrateOutboundAttachmentContents(env, await loadMessageAttachmentRefs(env, payload.messageId));
		// Fork (drain): a consumer started just before the shutdown does not claim; the retry goes out after the restart.
		if (outboundDraining(env)) return deferForDrain(env, payload.jobId, payload.messageId, due ?? new Date());
		const lease = await claimDeliveryJob(db, payload.jobId, payload.messageId, { from: ["retrying"] });
		if (lease) await deliverQueued(env, delivery, lease);
		return;
	}
	if (job.status !== "queued") return;
	// The job row is authoritative: rescheduling edits it while queued messages
	// already in flight still carry the old time.
	const scheduledAt = job.scheduledAt ?? new Date(payload.scheduledAt);
	const delivery = deliveryFromJob(payload.jobId, payload.messageId, job.payload);
	if (scheduledAt.getTime() > Date.now()) {
		await enqueueScheduledDelivery(env, delivery, scheduledAt);
		return;
	}
	// Load first: a failure here must leave the job queued so the queue retry can send it.
	delivery.attachments = await hydrateOutboundAttachmentContents(env, await loadMessageAttachmentRefs(env, payload.messageId));
	// Fork (drain): a consumer started just before the shutdown does not claim; the job stays queued for the restart.
	if (outboundDraining(env)) return deferForDrain(env, payload.jobId, payload.messageId, scheduledAt);
	// Claim the job before delivering. Cancelling deletes only a job that is still
	// "queued", so exactly one of cancel and delivery wins.
	const lease = await claimDeliveryJob(db, payload.jobId, payload.messageId, { from: ["queued"], dueAt: job.scheduledAt });
	if (!lease) {
		// Lost to a cancel or another consumer, or the send time moved after we
		// read it. In the last case the job is still queued: look again.
		const [current] = await db.select({ status: outboundJobs.status }).from(outboundJobs).where(eq(outboundJobs.id, payload.jobId)).limit(1);
		if (current?.status === "queued") await processOutboundQueue(env, payload);
		return;
	}
	await deliverQueued(env, delivery, lease, { recheckCeiling: true });
}

/**
 * Fork: a queued delivery does not throw once the job is claimed. Its outcome is recorded (sent, retrying, failed),
 * and the queue's own retries would only find a job that is no longer waiting. When nothing could be recorded, the
 * lease runs out and the delivery sweep takes the job over.
 */
async function deliverQueued(env: CloudflareEnv, delivery: PreparedDelivery, lease: Lease, options: { recheckCeiling?: boolean } = {}): Promise<void> {
	try {
		await deliverEmail(env, delivery, lease, options);
	} catch (error) {
		console.error(`Outbound job ${delivery.jobId} failed`, error instanceof Error ? error.message : error);
	}
}
