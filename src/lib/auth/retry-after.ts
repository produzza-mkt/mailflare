/** Seconds a `Retry-After` header asks to wait (delta-seconds or an HTTP date), at least one; undefined when it says nothing usable. */
export function retryAfterSeconds(value: string | null | undefined, now = Date.now()): number | undefined {
	const text = value?.trim();
	if (!text) return undefined;
	if (/^\d{1,9}$/.test(text)) return Math.max(1, Number(text));
	const at = Date.parse(text);
	return Number.isFinite(at) && /[a-z]/i.test(text) ? Math.max(1, Math.ceil((at - now) / 1000)) : undefined;
}
