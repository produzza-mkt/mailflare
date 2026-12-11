import { join } from "node:path";
import Database from "better-sqlite3";

/**
 * The Queue producer API with an in-process consumer, backed by a SQLite file
 * private to the runtime (`<DATA_DIR>/queue.sqlite`, not the app database, so
 * it needs no migrations and works with an external PostgreSQL/MySQL too).
 *
 * `send()` writes the job before it resolves. A row stays `pending` until its
 * consumer resolves and is then deleted, so delivery is at-least-once: a job in
 * flight when the process stops or crashes is delivered again on the next boot.
 * The retry policy matches wrangler.jsonc (three retries, ten seconds apart);
 * `attempts` and `run_at` are on disk, so delays and retry counts survive a
 * restart. An attempt is counted when delivery starts, so a job that kills the
 * process every time still runs out of attempts instead of crash-looping.
 * Exhausted jobs are kept as `failed` (error text redacted) for an operator to
 * inspect or requeue, see docs/deploy-docker.md; old ones are pruned.
 *
 * No module state: each runtime opens its own store, so several queue sets
 * (each with its own data directory) can live in one process.
 */
export type QueueConsumer = (body: unknown) => Promise<void>;
/** Called once when a job is moved to `failed`, e.g. to keep inbound raw mail out of the sweeper's reach. */
export type QueueExhaustedHandler = (body: unknown, error: unknown) => Promise<void>;

type Row = { id: number; body: string; attempts: number };

/** Due jobs started at once per queue. The in-memory queue had no cap; this only bounds a backlog found at boot. */
const MAX_CONCURRENT = 32;
const FAILED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const FAILED_MAX_ROWS = 1000;
/** setTimeout's ceiling; a later job is looked at again then. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Queue bodies can carry a credential (an IMAP import's password), which never goes to the log. */
function redactSecrets(body: unknown): unknown {
	return body && typeof body === "object" && "imapPassword" in body ? { ...body, imapPassword: "[redacted]" } : body;
}

/** Error text for the log and the failed row, with the body's credential cut out wherever it appears. */
function redactError(error: unknown, body: unknown): string {
	let text = error instanceof Error ? (error.stack ?? `${error.name}: ${error.message}`) : String(error);
	const secret = body && typeof body === "object" ? (body as { imapPassword?: unknown }).imapPassword : undefined;
	if (typeof secret === "string" && secret) text = text.split(secret).join("[redacted]");
	return text.slice(0, 4000);
}

export type QueueStoreOptions = { now?: () => number };

/** One SQLite file holding the jobs of every queue of a runtime. */
export class QueueStore {
	readonly db: Database.Database;
	readonly now: () => number;

	constructor(filename: string, options?: QueueStoreOptions) {
		this.now = options?.now ?? Date.now;
		this.db = new Database(filename);
		this.db.pragma("journal_mode = WAL");
		// FULL whatever SQLITE_SYNCHRONOUS says for the app database: an accepted job must survive a power loss.
		this.db.pragma("synchronous = FULL");
		this.db.pragma("busy_timeout = 5000");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS jobs (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				queue TEXT NOT NULL,
				body TEXT NOT NULL,
				attempts INTEGER NOT NULL DEFAULT 0,
				run_at INTEGER NOT NULL,
				state TEXT NOT NULL DEFAULT 'pending',
				error TEXT,
				created_at INTEGER NOT NULL,
				failed_at INTEGER
			);
			CREATE INDEX IF NOT EXISTS jobs_due ON jobs (queue, state, run_at);
		`);
	}

	close() {
		this.db.close();
	}
}

export class InProcessQueue {
	private consumer: QueueConsumer | null = null;
	private onExhausted: QueueExhaustedHandler | null = null;
	private readonly maxRetries: number;
	private readonly retryDelayMs: number;
	private readonly inFlight = new Map<number, Promise<void>>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private stopped = false;
	private pumping = false;
	private pumpAgain = false;

	constructor(readonly name: string, private readonly store: QueueStore, options?: { maxRetries?: number; retryDelayMs?: number }) {
		this.maxRetries = options?.maxRetries ?? 3;
		this.retryDelayMs = options?.retryDelayMs ?? 10_000;
		this.pruneFailed();
	}

	/** Delivery starts here, so jobs left from the last run wait until the app can process them. */
	setConsumer(consumer: QueueConsumer, options?: { onExhausted?: QueueExhaustedHandler }) {
		this.consumer = consumer;
		this.onExhausted = options?.onExhausted ?? null;
		this.pump();
	}

	/** Persisted before it resolves. Still accepted after `stop()` (requests finishing during shutdown); it runs on the next boot. */
	async send(body: unknown, options?: { delaySeconds?: number }) {
		this.insert(body, options?.delaySeconds);
		this.pump();
	}

	async sendBatch(messages: Iterable<{ body: unknown; delaySeconds?: number }>) {
		const list = [...messages];
		this.store.db.transaction(() => {
			for (const message of list) this.insert(message.body, message.delaySeconds);
		})();
		this.pump();
	}

	/** Jobs not finished yet, including the ones being delivered (as Cloudflare counts unacknowledged messages). */
	async metrics() {
		const row = this.store.db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE queue = ? AND state = 'pending'").get(this.name) as { n: number };
		return { backlogCount: row.n };
	}

	/** Stops starting deliveries and waits for the ones running. Pending jobs stay on disk. */
	async stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		await Promise.allSettled([...this.inFlight.values()]);
	}

	private insert(body: unknown, delaySeconds?: number) {
		const now = this.store.now();
		this.store.db
			.prepare("INSERT INTO jobs (queue, body, run_at, created_at) VALUES (?, ?, ?, ?)")
			.run(this.name, JSON.stringify(body ?? null), now + Math.max(0, delaySeconds ?? 0) * 1000, now);
	}

	/** Starts every due job not already running, then sets one timer for the next one. */
	private pump() {
		// A consumer or handler can send() synchronously while this loop starts jobs; run again afterwards instead
		// of nesting, so a row not yet marked in flight is never started twice.
		if (this.pumping) {
			this.pumpAgain = true;
			return;
		}
		this.pumping = true;
		try {
			do {
				this.pumpAgain = false;
				this.pumpOnce();
			} while (this.pumpAgain);
		} finally {
			this.pumping = false;
		}
	}

	private pumpOnce() {
		if (this.stopped || !this.consumer) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		const db = this.store.db;
		const now = this.store.now();
		const free = MAX_CONCURRENT - this.inFlight.size;
		if (free > 0) {
			const due = db
				.prepare("SELECT id, body, attempts FROM jobs WHERE queue = ? AND state = 'pending' AND run_at <= ? AND id NOT IN (SELECT value FROM json_each(?)) ORDER BY run_at, id LIMIT ?")
				.all(this.name, now, JSON.stringify([...this.inFlight.keys()]), free) as Row[];
			for (const row of due) this.start(row);
		}
		// Due jobs held back by the cap start when a running one finishes.
		const next = db.prepare("SELECT MIN(run_at) AS at FROM jobs WHERE queue = ? AND state = 'pending' AND run_at > ?").get(this.name, now) as { at: number | null };
		if (next.at !== null) {
			this.timer = setTimeout(() => this.pump(), Math.min(MAX_TIMER_MS, Math.max(0, next.at - now)));
			this.timer.unref?.();
		}
	}

	private start(row: Row) {
		const body = JSON.parse(row.body) as unknown;
		// Every allowed delivery was started and none finished: the process died during each.
		const interrupted = row.attempts > this.maxRetries;
		if (!interrupted) this.store.db.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = ?").run(row.id);
		const run = interrupted
			? this.fail(row.id, body, new Error(`Delivery interrupted ${row.attempts} times (process stopped or crashed)`))
			: this.deliver(row.id, body, row.attempts + 1);
		const delivery = run.finally(() => {
			this.inFlight.delete(row.id);
			this.pump();
		});
		this.inFlight.set(row.id, delivery);
	}

	private async deliver(id: number, body: unknown, attempts: number) {
		try {
			await this.consumer!(body);
			this.store.db.prepare("DELETE FROM jobs WHERE id = ?").run(id);
		} catch (error) {
			console.error(`Queue ${this.name}: job ${id} failed (attempt ${attempts})`, redactError(error, body));
			if (attempts <= this.maxRetries) this.store.db.prepare("UPDATE jobs SET run_at = ? WHERE id = ?").run(this.store.now() + this.retryDelayMs, id);
			else await this.fail(id, body, error);
		}
	}

	private async fail(id: number, body: unknown, error: unknown) {
		// A kept row loses the credential: a resumed IMAP import asks for the password again anyway.
		const kept = body && typeof body === "object" && "imapPassword" in body ? JSON.stringify({ ...body, imapPassword: undefined }) : null;
		this.store.db
			.prepare("UPDATE jobs SET state = 'failed', error = ?, failed_at = ?, body = COALESCE(?, body) WHERE id = ?")
			.run(redactError(error, body), this.store.now(), kept, id);
		console.error(`Queue ${this.name}: giving up on job ${id} after ${this.maxRetries} retries; kept as failed in queue.sqlite`, redactSecrets(body));
		this.pruneFailed();
		await this.onExhausted?.(body, error).catch((hookError) => console.error(`Queue ${this.name}: exhausted-job handler failed for job ${id}`, redactError(hookError, body)));
	}

	private pruneFailed() {
		const db = this.store.db;
		db.prepare("DELETE FROM jobs WHERE queue = ? AND state = 'failed' AND failed_at < ?").run(this.name, this.store.now() - FAILED_RETENTION_MS);
		db.prepare("DELETE FROM jobs WHERE queue = ? AND state = 'failed' AND id NOT IN (SELECT id FROM jobs WHERE queue = ? AND state = 'failed' ORDER BY id DESC LIMIT ?)")
			.run(this.name, this.name, FAILED_MAX_ROWS);
	}
}

export function openQueueStore(dataDir: string, options?: QueueStoreOptions): QueueStore {
	return new QueueStore(join(dataDir, "queue.sqlite"), options);
}

export function openQueue<T>(name: string, store: QueueStore, options?: { maxRetries?: number; retryDelayMs?: number }): Queue<T> & InProcessQueue {
	return new InProcessQueue(name, store, options) as unknown as Queue<T> & InProcessQueue;
}
