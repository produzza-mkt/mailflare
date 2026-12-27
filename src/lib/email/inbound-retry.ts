/** Must match `max_retries` on the mailflare-inbound consumer in wrangler.jsonc; the self-hosted queue uses it too. */
export const INBOUND_MAX_RETRIES = 12;

/** Backoff between inbound attempts: 10 s doubling to a 1 h cap, so 12 retries span about 4 hours. */
export function inboundRetryDelaySeconds(attempts: number): number {
	return Math.min(10 * 2 ** Math.max(0, attempts - 1), 3600);
}
