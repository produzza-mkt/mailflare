/**
 * The SIGTERM/SIGINT handler of the self-hosted server (docs/outbound-delivery.md, "Draining at shutdown").
 *
 * `stop` runs once, at the first signal: everything stops starting new work there (the queues no longer start jobs,
 * outbound sends no longer claim one, the scheduler and the listeners stop) and returns what is still running. The
 * process exits when all of that has settled, or after the drain time, whichever comes first. A send cut off by the
 * drain time keeps its lease, and the delivery sweep settles it after the restart, never sending it twice.
 *
 * A second signal (Ctrl+C twice) exits at once.
 */
export const DEFAULT_DRAIN_SECONDS = 25;

/** `OUTBOUND_DRAIN_SECONDS` in milliseconds: the default when unset or not a number of seconds; 0 waits for nothing. */
export function drainMsFrom(value: string | undefined): number {
	const seconds = value?.trim() ? Number(value) : Number.NaN;
	return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : DEFAULT_DRAIN_SECONDS * 1000;
}

export function createShutdown(options: { drainMs: number; stop: () => Promise<unknown>[]; exit: (code: number) => void }): () => void {
	let shuttingDown = false;
	return () => {
		if (shuttingDown) return options.exit(0);
		shuttingDown = true;
		const deadline = setTimeout(() => options.exit(0), options.drainMs);
		deadline.unref?.();
		void Promise.allSettled(options.stop()).then(() => {
			clearTimeout(deadline);
			options.exit(0);
		});
	};
}
