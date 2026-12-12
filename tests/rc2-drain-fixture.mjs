import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Shared by tests/rc2-drain*.test.mjs (lote DRAIN): the outbound send path, the delivery sweep and the self-hosted
// queue, built once per test file, plus a fixture with one account and a scripted Cloudflare-binding provider.

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function loadModules(extra = {}) {
	const outDir = mkdtempSync(join(root, "tests", ".tmp-rc2-drain-"));
	after(() => rmSync(outDir, { recursive: true, force: true }));
	await build({
		entryPoints: {
			send: join(root, "src/lib/email/send.ts"),
			sweep: join(root, "src/lib/email/outbound-sweep.ts"),
			database: join(root, "server/runtime/sqlite-database.ts"),
			migrate: join(root, "server/runtime/migrate.ts"),
			queue: join(root, "server/runtime/queue.ts"),
			...extra,
		},
		outdir: outDir,
		outExtension: { ".js": ".mjs" },
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
		logLevel: "silent",
	});
	const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
	const modules = {};
	for (const name of ["send", "sweep", "database", "migrate", "queue", ...Object.keys(extra)]) modules[name] = await load(name);

	// Nothing leaves the process (the send path also looks up recipient avatars).
	const processFetch = globalThis.fetch;
	globalThis.fetch = () => Promise.resolve(new Response("{}", { status: 404 }));
	after(() => { globalThis.fetch = processFetch; });
	return { ...modules, outDir };
}

const seconds = (ms = Date.now()) => Math.floor(ms / 1000);

/** A provider whose calls wait until the test releases them (or never); with `auto` they are accepted at once. */
export function scriptedProvider({ auto = false } = {}) {
	const calls = [];
	const waiting = [];
	return {
		calls,
		release: () => { for (const resolve of waiting.splice(0)) resolve(); },
		binding: {
			send: (message) => {
				calls.push(message);
				if (auto) return Promise.resolve({ messageId: `<cf-${calls.length}@example.com>` });
				return new Promise((resolve) => waiting.push(() => resolve({ messageId: `<cf-${calls.length}@example.com>` })));
			},
		},
	};
}

/** A database with one sender, and the runtime's real outbound queue (in `<tmp>/queue.sqlite`). */
export async function createFixture(t, { send: sendModule, database: databaseModule, migrate, queue: queueModule }, provider) {
	const dir = mkdtempSync(join(tmpdir(), "mailflare-drain-"));
	const database = new databaseModule.SqliteDatabase(join(dir, "mailflare.sqlite"));
	const store = queueModule.openQueueStore(dir);
	t.after(() => {
		if (store.db.open) store.close();
		database.db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await migrate.applyMigrations(database, join(root, "drizzle/migrations"));
	const raw = database.db;
	const now = seconds();
	raw.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', 'admin', ?)").run(now);
	raw.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', ?)").run(now);
	raw.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
	const outboundQueue = queueModule.openQueue("outbound", store);
	const env = {
		DB: database,
		BUCKET: { put: async () => undefined, get: async () => null, delete: async () => undefined, head: async () => null },
		EMAIL: provider.binding,
		OUTBOUND_QUEUE: outboundQueue,
	};
	outboundQueue.setConsumer((body) => sendModule.processOutboundQueue(env, body));
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Quarterly report", text: "hello", ...overrides });
	const job = (id) => id
		? raw.prepare("SELECT * FROM outbound_jobs WHERE id = ?").get(id)
		: raw.prepare("SELECT * FROM outbound_jobs ORDER BY created_at DESC, rowid DESC LIMIT 1").get();
	const row = (jobId) => raw.prepare("SELECT * FROM outbound_delivery WHERE job_id = ?").get(jobId);
	const pendingWakeUps = () => store.db.prepare("SELECT body FROM jobs WHERE queue = 'outbound' AND state = 'pending'").all().map((r) => JSON.parse(r.body));
	/** A queued job due now, as the queue consumer finds it. */
	const insertDueJob = () => {
		const jobId = `job_${crypto.randomUUID()}`;
		const messageId = `msg_${crypto.randomUUID()}`;
		const due = now - 5;
		raw.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES (?, 'u1', 'mb1', 'outbound', 'kevin@example.com', 'anna@example.org', 's', 'queued', 1, ?)").run(messageId, now);
		const payload = JSON.stringify({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: ["anna@example.org"], cc: [], bcc: [], subject: "s", text: "t" });
		raw.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, scheduled_at, created_at, updated_at) VALUES (?, 'u1', ?, 'queued', ?, ?, ?, ?)").run(jobId, messageId, payload, due, now, now);
		return { jobId, messageId, wake: { kind: "email.scheduled", jobId, messageId, scheduledAt: new Date(due * 1000).toISOString() } };
	};
	return { dir, env, raw, store, outboundQueue, input, job, row, pendingWakeUps, insertDueJob };
}

export async function until(condition, timeoutMs = 3000) {
	const start = Date.now();
	while (!(await condition())) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
