import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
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

/**
 * Rc2 B5: the IMAP import password of a pending job is sealed (AES-256-GCM) with a key derived from
 * `MCP_ENCRYPTION_KEY` before the row is written, and opened only when the job is delivered, so `queue.sqlite` (and a
 * copy of the data directory) does not hold it in clear text. A row written before this, or by a runtime without the
 * key, holds the password as a string and is delivered as it is. Without a key (or one shorter than 16 characters, the
 * MCP rule) the password is stored as before and the operator is warned once.
 */
const SECRET_FIELD = "imapPassword";
const MIN_KEY_LENGTH = 16;
/** Binds the ciphertext to its use, so it cannot be swapped with anything else sealed with the same key. */
const SEAL_CONTEXT = "mailflare-queue:imapPassword:v1";
type Sealed = { sealed: "v1"; iv: string; data: string; tag: string };

const isSealed = (value: unknown): value is Sealed =>
	!!value && typeof value === "object" && (value as Sealed).sealed === "v1" && typeof (value as Sealed).iv === "string" && typeof (value as Sealed).data === "string" && typeof (value as Sealed).tag === "string";

function sealSecret(key: Buffer, secret: string): Sealed {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(SEAL_CONTEXT));
	const data = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
	return { sealed: "v1", iv: Buffer.from(iv).toString("base64"), data: data.toString("base64"), tag: Buffer.from(cipher.getAuthTag()).toString("base64") };
}

function openSecret(key: Buffer | null, sealed: Sealed): string {
	if (!key) throw new Error("The job's IMAP password is sealed and cannot be opened: MCP_ENCRYPTION_KEY is not set");
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
		decipher.setAAD(Buffer.from(SEAL_CONTEXT));
		decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
		return Buffer.concat([decipher.update(Buffer.from(sealed.data, "base64")), decipher.final()]).toString("utf8");
	} catch {
		throw new Error("The job's IMAP password cannot be opened; MCP_ENCRYPTION_KEY may have changed");
	}
}

export type QueueStoreOptions = {
	now?: () => number;
	/** `MCP_ENCRYPTION_KEY` of the runtime: seals the IMAP import password of queued jobs (rc2 B5). */
	secretKey?: string;
};

/** One SQLite file holding the jobs of every queue of a runtime. */
export class QueueStore {
	readonly db: Database.Database;
	readonly now: () => number;
	private readonly key: Buffer | null;
	private warned = false;

	constructor(filename: string, options?: QueueStoreOptions) {
		this.now = options?.now ?? Date.now;
		const secret = options?.secretKey?.trim();
		this.key = secret && secret.length >= MIN_KEY_LENGTH ? createHash("sha256").update(`${SEAL_CONTEXT}:${secret}`).digest() : null;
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

	/** The body as it is written to disk: with the password sealed when there is a key. */
	seal(body: unknown): unknown {
		if (!body || typeof body !== "object" || typeof (body as Record<string, unknown>)[SECRET_FIELD] !== "string") return body;
		if (!this.key) {
			if (!this.warned) console.warn("Queue: MCP_ENCRYPTION_KEY is not set (or shorter than 16 characters), so an IMAP import password waits in queue.sqlite in clear text until its job runs");
			this.warned = true;
			return body;
		}
		return { ...body, [SECRET_FIELD]: sealSecret(this.key, (body as Record<string, string>)[SECRET_FIELD]) };
	}

	/** The body as the consumer gets it: the password opened (a clear-text one from an older row is left as it is). Throws when it cannot be opened. */
	open(body: unknown): unknown {
		if (!body || typeof body !== "object" || !isSealed((body as Record<string, unknown>)[SECRET_FIELD])) return body;
		return { ...body, [SECRET_FIELD]: openSecret(this.key, (body as Record<string, Sealed>)[SECRET_FIELD]) };
	}
}

export class InProcessQueue {
	private consumer: QueueConsumer | null = null;
	private onExhausted: QueueExhaustedHandler | null = null;
	private readonly maxRetries: number;
	private readonly retryDelayMs: number;
	private readonly inFlight = new Map<number, Promise<void>>();
	private readonly held = new Set<Promise<void>>();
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

	/** Stops starting deliveries and waits for the ones running, and for the work handed to `hold()`. Pending jobs stay on disk. */
	async stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		// Fork (drain): work can still be handed over while this waits (a claim that was already under way).
		while (this.inFlight.size || this.held.size) await Promise.allSettled([...this.inFlight.values(), ...this.held]);
	}

	/** Fork (drain, docs/outbound-delivery.md): true once `stop()` was called. Outbound sends no longer claim a job then. */
	get stopping(): boolean {
		return this.stopped;
	}

	/**
	 * Fork (drain): work running outside the queue that `stop()` must wait for, such as an immediate send claimed inside
	 * a request or an SMTP submission session. It stays held until it settles.
	 */
	hold(work: Promise<unknown>) {
		const held: Promise<void> = work.then(() => undefined, () => undefined).finally(() => this.held.delete(held));
		this.held.add(held);
	}

	private insert(body: unknown, delaySeconds?: number) {
		const now = this.store.now();
		this.store.db
			.prepare("INSERT INTO jobs (queue, body, run_at, created_at) VALUES (?, ?, ?, ?)")
			.run(this.name, JSON.stringify(this.store.seal(body ?? null)), now + Math.max(0, delaySeconds ?? 0) * 1000, now);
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
		const stored = JSON.parse(row.body) as unknown;
		let body = stored;
		let unreadable: unknown = null;
		try {
			body = this.store.open(stored);
		} catch (error) {
			// A password that cannot be opened (the key changed or is gone): the job cannot run, and is not retried.
			unreadable = error;
		}
		// Every allowed delivery was started and none finished: the process died during each.
		const interrupted = row.attempts > this.maxRetries;
		if (!interrupted) this.store.db.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE id = ?").run(row.id);
		const run = interrupted
			? this.fail(row.id, body, new Error(`Delivery interrupted ${row.attempts} times (process stopped or crashed)`))
			: unreadable
				? this.fail(row.id, body, unreadable)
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
