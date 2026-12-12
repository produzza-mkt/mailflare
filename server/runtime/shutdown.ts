/**
 * The SIGTERM/SIGINT handler of the self-hosted server (docs/outbound-delivery.md, "Draining at shutdown").
 *
 * `stop` runs once, at the first signal: everything stops starting new work there (the queues no longer start jobs,
 * outbound sends no longer claim one, the scheduler and the listeners stop). It returns two lists:
 *
 * - `draining`: the queues (and so the claimed sends). They get up to the drain time.
 * - `closing`: the listeners and the HTTP server. They get what they had before the drain existed, 8 s from the
 *   signal; an open WebSocket or event stream keeps the HTTP server from closing, so this is usually what ends it.
 *
 * The process exits once both are done, or out of time. After the drain settles, the closing side still gets a short
 * tail, so the HTTP answer of a send that just finished is written before the exit. A send cut off by the drain time
 * keeps its lease, and the delivery sweep settles it after the restart, never sending it twice.
 *
 * A second signal (Ctrl+C twice) exits at once.
 */
export const DEFAULT_DRAIN_SECONDS = 25;
/** What the listeners and the HTTP server got before the drain existed. */
export const CLOSE_GRACE_MS = 8000;
/** After the drain settles: time for the answers of the requests whose sends it waited for. */
export const ANSWER_TAIL_MS = 1000;

/** `OUTBOUND_DRAIN_SECONDS` in milliseconds: the default when unset or not a number of seconds; 0 waits for no send. */
export function drainMsFrom(value: string | undefined): number {
	const seconds = value?.trim() ? Number(value) : Number.NaN;
	return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : DEFAULT_DRAIN_SECONDS * 1000;
}

const sleep = (ms: number) => new Promise<void>((resolve) => {
	setTimeout(resolve, Math.max(0, ms)).unref?.();
});

export function createShutdown(options: {
	drainMs: number;
	closeGraceMs?: number;
	tailMs?: number;
	stop: () => { draining: Promise<unknown>[]; closing: Promise<unknown>[] };
	exit: (code: number) => void;
}): () => void {
	const closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS;
	const tailMs = options.tailMs ?? ANSWER_TAIL_MS;
	let shuttingDown = false;
	return () => {
		if (shuttingDown) return options.exit(0);
		shuttingDown = true;
		const started = Date.now();
		const { draining, closing } = options.stop();
		const closed = Promise.allSettled(closing);
		void Promise.race([Promise.allSettled(draining), sleep(options.drainMs)])
			.then(() => Promise.race([closed, sleep(Math.max(closeGraceMs - (Date.now() - started), tailMs))]))
			.then(() => options.exit(0));
	};
}
