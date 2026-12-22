const DEFAULT_RANGE_MS = 31 * 86_400_000;

export function parseEventRange(params: URLSearchParams) {
	const start = new Date(params.get("start") ?? Date.now());
	const end = new Date(params.get("end") ?? start.getTime() + DEFAULT_RANGE_MS);
	if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || end <= start) return null;
	return { start, end };
}
