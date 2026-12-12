/**
 * Fork (docs/outbound-delivery.md): what one provider call tells us about a message.
 *
 * - `accepted`: the provider took it.
 * - `permanent`: the provider answered with a refusal that sending again cannot fix (bad recipient, policy, size,
 *   unverified sender). The message fails now, with the provider's reason.
 * - `temporary`: the provider certainly did not take it and later may (network failure before the request left,
 *   429, quota, 5xx, maintenance, a provider configuration problem the operator can fix). Retried; may fail over.
 * - `ambiguous`: the request may have reached the provider and we got no answer (timeout or reset after sending,
 *   an unknown error). Retried only where the provider deduplicates (Resend's idempotency key); never failed over.
 */
export type OutcomeScope = "message" | "rate" | "quota" | "account" | "outage";

export type ProviderOutcome =
	| { kind: "accepted"; messageId: string }
	| { kind: "permanent"; reason: string; code?: string }
	| {
		kind: "temporary";
		reason: string;
		code?: string;
		/** Rate limit, quota, account (suspended, paused, bad credentials) or outage feed the circuit breaker; "message" (one recipient's 4xx) does not. */
		scope: OutcomeScope;
		retryAfterMs?: number;
		/** When the provider's quota resets, if it says or the quota is calendar based. */
		resetAt?: number;
	}
	| {
		kind: "ambiguous";
		reason: string;
		code?: string;
		/** Sending again with the same key cannot succeed or prove anything (Resend's key reused with another body). */
		final?: boolean;
		retryAfterMs?: number;
	};

/** An HTTP error from a provider API, with what the classifier needs from the response. */
export class ProviderHttpError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string,
		readonly retryAfterMs?: number,
	) {
		super(message);
		this.name = "ProviderHttpError";
	}
}

/** `Retry-After` as milliseconds: delta seconds or an HTTP date. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
	if (!value) return undefined;
	const trimmed = value.trim();
	if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
	const at = Date.parse(trimmed);
	return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const nextUtcMidnight = (now: number) => {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
};
const nextUtcMonth = (now: number) => {
	const date = new Date(now);
	return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
};

/** Network error codes raised before a request can have left the machine: the provider never saw it. */
const BEFORE_REQUEST_CODES = new Set([
	"ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL",
	"UND_ERR_CONNECT_TIMEOUT", "UND_ERR_CONNECT", "CERT_HAS_EXPIRED", "DEPTH_ZERO_SELF_SIGNED_CERT",
	"UNABLE_TO_VERIFY_LEAF_SIGNATURE", "ERR_TLS_CERT_ALTNAME_INVALID", "SELF_SIGNED_CERT_IN_CHAIN",
]);

/** SMTP commands sent before the message data: a failure during them means the relay never got the message. */
const SMTP_BEFORE_DATA = new Set(["CONN", "EHLO", "HELO", "LHLO", "STARTTLS", "AUTH", "AUTH PLAIN", "AUTH LOGIN", "AUTH XOAUTH2", "AUTH CRAM-MD5", "MAIL FROM", "RCPT TO"]);

/** Codes of the Cloudflare send binding for refusals that sending again cannot fix. */
const CLOUDFLARE_FINAL_CODES = new Set(["E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED", "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY_RECIPIENTS", "E_CONTENT_TOO_LARGE", "E_HEADER_NOT_ALLOWED"]);

function networkCode(error: unknown): string | null {
	for (let current = error, depth = 0; current && typeof current === "object" && depth < 5; depth += 1) {
		const code = (current as { code?: unknown }).code;
		if (typeof code === "string" && code) return code;
		current = (current as { cause?: unknown }).cause;
	}
	return null;
}

function messageOf(error: unknown): string {
	return (error instanceof Error ? error.message : String(error ?? "")).slice(0, 300) || "Send failed";
}

/** AWS SES error codes (SendEmail v2) and what they mean for a retry. */
function classifyAws(code: string, status: number, reason: string, retryAfterMs: number | undefined, now: number): ProviderOutcome | null {
	if (code === "TooManyRequestsException" || /Throttl/.test(code)) return { kind: "temporary", reason, code, scope: "rate", retryAfterMs };
	// SES uses LimitExceededException for the daily sending quota (a rolling 24 hours, so no fixed reset).
	if (code === "LimitExceededException") return { kind: "temporary", reason, code, scope: "quota", retryAfterMs };
	if (code === "SendingPausedException" || code === "AccountSuspendedException") return { kind: "temporary", reason, code, scope: "account" };
	if (code === "MessageRejected" || code === "MailFromDomainNotVerifiedException" || code === "BadRequestException") return { kind: "permanent", reason, code };
	// A missing configuration set or tenant is the operator's to fix; the message itself is fine.
	if (code === "NotFoundException") return { kind: "temporary", reason, code, scope: "account" };
	void status; void now;
	return null;
}

/**
 * Turns an error thrown while calling a provider into an outcome. Unknown errors are ambiguous: the request may
 * have gone out, so treating them as "not sent" could duplicate the message.
 */
export function classifyProviderError(error: unknown, now = Date.now()): ProviderOutcome {
	const reason = messageOf(error);
	if (!error || typeof error !== "object") return { kind: "ambiguous", reason };
	const { status, code, responseCode, command, retryAfterMs, name } = error as {
		status?: unknown; code?: unknown; responseCode?: unknown; command?: unknown; retryAfterMs?: unknown; name?: unknown;
	};
	const after = typeof retryAfterMs === "number" ? retryAfterMs : undefined;
	const codeText = typeof code === "string" ? code : "";

	// The provider answered over HTTP.
	if (typeof status === "number" && status >= 400) {
		const aws = codeText ? classifyAws(codeText, status, reason, after, now) : null;
		if (aws) return aws;
		if (status === 429) {
			if (codeText === "daily_quota_exceeded") return { kind: "temporary", reason, code: codeText, scope: "quota", retryAfterMs: after, resetAt: nextUtcMidnight(now) };
			if (codeText === "monthly_quota_exceeded") return { kind: "temporary", reason, code: codeText, scope: "quota", retryAfterMs: after, resetAt: nextUtcMonth(now) };
			return { kind: "temporary", reason, code: codeText || undefined, scope: "rate", retryAfterMs: after };
		}
		if (status === 409) {
			// Another request with this idempotency key is still running: it may succeed, so wait and ask again.
			if (codeText === "concurrent_idempotent_requests") return { kind: "ambiguous", reason, code: codeText, retryAfterMs: after ?? 30_000 };
			// The key was used with a different body: an earlier attempt reached the provider, and resending proves nothing.
			if (codeText === "invalid_idempotent_request") return { kind: "ambiguous", reason, code: codeText, final: true };
			return { kind: "temporary", reason, code: codeText || undefined, scope: "outage", retryAfterMs: after };
		}
		if (status === 408) return { kind: "temporary", reason, code: codeText || undefined, scope: "outage", retryAfterMs: after };
		if (status >= 500) return { kind: "temporary", reason, code: codeText || undefined, scope: "outage", retryAfterMs: after };
		// Credentials and account state are the operator's to fix; the message is fine and may go later or elsewhere.
		if (status === 401 || codeText === "suspended_api_key" || codeText === "restricted_api_key" || codeText === "missing_api_key" || (status === 403 && /AccessDenied|InvalidClientTokenId|SignatureDoesNotMatch|UnrecognizedClient|ExpiredToken/.test(codeText))) {
			return { kind: "temporary", reason, code: codeText || undefined, scope: "account" };
		}
		return { kind: "permanent", reason, code: codeText || undefined };
	}

	// An SMTP relay answered.
	if (typeof responseCode === "number" && responseCode >= 400) {
		if (codeText === "EAUTH") return { kind: "temporary", reason, code: codeText, scope: "account" };
		if (responseCode >= 500) return { kind: "permanent", reason, code: String(responseCode) };
		// Fork rc2 (B10): a 4xx to one recipient (greylisting, mailbox busy) says nothing about the relay: the message is
		// retried, the provider's circuit breaker is not told. 421 (service not available) is about the relay.
		if (typeof command === "string" && command.toUpperCase() === "RCPT TO" && responseCode !== 421) return { kind: "temporary", reason, code: String(responseCode), scope: "message" };
		return { kind: "temporary", reason, code: String(responseCode), scope: responseCode === 452 || responseCode === 451 ? "rate" : "outage" };
	}
	// An SMTP relay did not answer: before the message data it never had the message.
	if (typeof command === "string" || ["ECONNECTION", "EDNS", "ETLS", "EAUTH", "ESOCKET", "ETIMEDOUT", "EENVELOPE", "EMESSAGE", "EPROTOCOL"].includes(codeText)) {
		if (codeText === "ECONNECTION" || codeText === "EDNS" || codeText === "ETLS" || codeText === "EAUTH") return { kind: "temporary", reason, code: codeText, scope: codeText === "EAUTH" ? "account" : "outage" };
		if (typeof command === "string" && SMTP_BEFORE_DATA.has(command.toUpperCase())) return { kind: "temporary", reason, code: codeText || undefined, scope: "outage" };
		if (codeText === "ECONNREFUSED" || BEFORE_REQUEST_CODES.has(codeText)) return { kind: "temporary", reason, code: codeText, scope: "outage" };
		return { kind: "ambiguous", reason, code: codeText || undefined };
	}

	// The Cloudflare send binding answered with a code.
	if (/^E_[A-Z_]+$/.test(codeText)) {
		if (CLOUDFLARE_FINAL_CODES.has(codeText)) return { kind: "permanent", reason, code: codeText };
		return { kind: "temporary", reason, code: codeText, scope: /RATE|LIMIT|QUOTA/.test(codeText) ? "rate" : "outage" };
	}

	// Our own per-attempt timeout: the request may be on the provider's side already.
	if (name === "TimeoutError" || name === "AbortError") return { kind: "ambiguous", reason: "The sending service did not answer in time", code: String(name) };

	// fetch: the connection never got as far as sending the request.
	const network = networkCode(error);
	if (network && BEFORE_REQUEST_CODES.has(network)) return { kind: "temporary", reason: `Could not reach the sending service (${network})`, code: network, scope: "outage" };
	if (network) return { kind: "ambiguous", reason: `The connection to the sending service broke (${network})`, code: network };
	return { kind: "ambiguous", reason };
}

/** Whether the provider deduplicates a repeated request, so an ambiguous attempt can be retried without risk. */
export function isIdempotentProvider(provider: string | null | undefined): boolean {
	return provider === "resend";
}
