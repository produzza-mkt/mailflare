// RC2-DEBUG: temporary instrumentation for D-STEPUP-BCL (plan L1). Removed in L2. Never logs a whole sid or token.
export function rc2h(value: unknown): string {
	if (typeof value !== "string" || value.length === 0) return "none";
	let hash = 2166136261;
	for (let index = 0; index < value.length; index++) {
		hash ^= value.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}
	return (hash >>> 0).toString(16).padStart(8, "0").slice(0, 6);
}

export function rc2log(event: string, data: Record<string, unknown>): void {
	console.log(`RC2-DEBUG ${event} ${JSON.stringify({ t: new Date().toISOString(), ...data })}`);
}
