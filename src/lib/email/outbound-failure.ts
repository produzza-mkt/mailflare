import { newId } from "@/lib/ids";
import type { StoredOutboundFailure } from "./outbound-failure-types";

function classifyFailure(error: unknown, providerStarted: boolean): Omit<StoredOutboundFailure, "detail" | "version"> {
	if (!providerStarted) return { kind: "preparation", retrySafe: true };
	const detail = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	const metadata = error as { status?: unknown; responseCode?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
	if (metadata?.code === 10208 || metadata?.code === "email.sending.error.email.recipient_plan_restricted"
		|| /email\.sending\.error\.email\.recipient_plan_restricted|\bCloudflare Email Sending failed \(403\):.*\b10208\b/i.test(detail)) {
		return { kind: "rejected", reference: "Cloudflare 10208", retrySafe: true };
	}
	const smtp = typeof metadata?.responseCode === "number"
		? metadata.responseCode
		: Number(/^SMTP [\w -]+ failed: ([45]\d\d)\b/.exec(detail)?.[1]);
	if (smtp >= 400 && smtp < 600) {
		return { kind: smtp < 500 ? "temporary" : "rejected", reference: `SMTP ${smtp}`, retrySafe: true };
	}
	const http = typeof metadata?.status === "number"
		? metadata.status
		: Number(/^(?:Cloudflare Email Sending failed|Resend: request failed|AWS request failed) \((\d{3})\)/.exec(detail)?.[1]);
	if (http === 429) return { kind: "temporary", reference: "HTTP 429", retrySafe: true };
	if (http === 408 || (http >= 500 && http < 600)) {
		return { kind: "temporary", reference: `HTTP ${http}`, retrySafe: false };
	}
	if (http >= 400 && http < 500 && http !== 409) {
		return { kind: "rejected", reference: `HTTP ${http}`, retrySafe: true };
	}
	const code = metadata?.cause?.code ?? metadata?.code;
	if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN" || code === "UND_ERR_CONNECT_TIMEOUT") {
		return { kind: "temporary", retrySafe: true };
	}
	if (code === "ETIMEDOUT" || code === "ECONNRESET" || /fetch failed|network error|timed? ?out|timeout/i.test(detail)) {
		return { kind: "temporary", retrySafe: false };
	}
	return { kind: "unconfirmed", retrySafe: false };
}

export function createOutboundFailure(error: unknown, providerStarted: boolean): StoredOutboundFailure {
	return {
		...classifyFailure(error, providerStarted),
		version: newId("failure"),
		detail: error instanceof Error ? error.message : "Send failed",
	};
}

/** Existing jobs store a plain error message. Only recognized rejections are safe to replay. */
export function readOutboundFailure(error: string | null, jobId: string): StoredOutboundFailure {
	if (error?.startsWith("{")) {
		try {
			const stored = JSON.parse(error) as Partial<StoredOutboundFailure> | null;
			if (stored && typeof stored.version === "string" && typeof stored.detail === "string"
				&& typeof stored.retrySafe === "boolean"
				&& (stored.kind === "preparation" || stored.kind === "rejected" || stored.kind === "temporary" || stored.kind === "unconfirmed")) {
				return {
					kind: stored.kind,
					version: stored.version,
					detail: stored.detail,
					retrySafe: stored.retrySafe,
					reference: stored.reference && /^(?:HTTP [45]\d\d|SMTP [45]\d\d|Cloudflare 10208)$/.test(stored.reference) ? stored.reference : undefined,
				};
			}
		} catch {
			// Unrecognized data is treated the same as a legacy error.
		}
	}
	return { ...classifyFailure(error, true), detail: error ?? "Send failed", version: jobId };
}
