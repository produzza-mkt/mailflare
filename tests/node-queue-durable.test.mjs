import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The self-hosted queue keeps jobs in <DATA_DIR>/queue.sqlite: accepted jobs survive a restart or a crash,
// are retried per wrangler.jsonc, and end up `failed` (never silently dropped) when retries run out.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-node-queue-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "server/runtime/queue.ts")],
	outfile: join(outDir, "queue.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "silent",
});
const { openQueue, openQueueStore } = await import(pathToFileURL(join(outDir, "queue.mjs")).href);
const Database = createRequire(import.meta.url)("better-sqlite3");

// Removed after every test has closed its stores (Windows cannot remove an open file).
const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function dataDir() {
	const dir = mkdtempSync(join(tmpdir(), "mailflare-queue-"));
	dirs.push(dir);
	return dir;
}

/** Opens a store and closes it when the test ends. */
function store(t, dir, options) {
	const opened = openQueueStore(dir, options);
	t.after(() => { if (opened.db.open) opened.close(); });
	return opened;
}

function rows(dir) {
	const db = new Database(join(dir, "queue.sqlite"), { readonly: true });
	try { return db.prepare("SELECT * FROM jobs ORDER BY id").all(); } finally { db.close(); }
}

async function until(condition, timeoutMs = 2000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const quiet = (t) => t.mock.method(console, "error", () => {});

test("a job is on disk before send() resolves", async (t) => {
	const dir = dataDir(t);
	const queue = openQueue("q", store(t, dir));
	await queue.send({ kind: "x", n: 1 }, { delaySeconds: 30 });
	const [row] = rows(dir);
	assert.equal(row.queue, "q");
	assert.deepEqual(JSON.parse(row.body), { kind: "x", n: 1 });
	assert.equal(row.state, "pending");
	assert.equal(row.attempts, 0);
	assert.ok(row.run_at - row.created_at === 30_000);
});

test("a successful job's row is deleted", async (t) => {
	const dir = dataDir(t);
	const queue = openQueue("q", store(t, dir));
	const seen = [];
	queue.setConsumer(async (body) => { seen.push(body); });
	await queue.send({ n: 1 });
	await queue.sendBatch([{ body: { n: 2 } }, { body: { n: 3 } }]);
	await until(() => seen.length === 3);
	await queue.stop();
	assert.deepEqual(seen.map((body) => body.n).sort(), [1, 2, 3]);
	assert.equal(rows(dir).length, 0);
});

test("after a crash, a new instance delivers pending and in-flight jobs", async (t) => {
	const dir = dataDir(t);
	const first = openQueue("q", store(t, dir));
	let started = 0;
	first.setConsumer(() => { started += 1; return new Promise(() => {}); }); // dies mid-delivery
	await first.send({ id: "in-flight" });
	await until(() => started === 1);
	void first.stop(); // the process is gone: nothing more starts, the delivery never finishes
	await first.send({ id: "pending" }); // accepted while stopping, never started

	const second = openQueue("q", store(t, dir));
	const seen = [];
	second.setConsumer(async (body) => { seen.push(body.id); });
	await until(() => seen.length === 2);
	assert.deepEqual(seen.sort(), ["in-flight", "pending"]);
	await until(() => rows(dir).length === 0);
	await second.stop();
});

test("a delay is honoured across a restart", async (t) => {
	const dir = dataDir(t);
	let now = 1_000_000;
	const first = openQueue("q", store(t, dir, { now: () => now }));
	await first.send({ id: "later" }, { delaySeconds: 60 });
	await first.stop();

	now += 30_000;
	const seen = [];
	const second = openQueue("q", store(t, dir, { now: () => now }));
	second.setConsumer(async (body) => { seen.push(body.id); });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.deepEqual(seen, [], "not due yet");
	await second.stop();

	now += 31_000;
	const third = openQueue("q", store(t, dir, { now: () => now }));
	third.setConsumer(async (body) => { seen.push(body.id); });
	await until(() => seen.length === 1);
	assert.deepEqual(seen, ["later"]);
	await third.stop();
});

test("a failing job is retried three times with the retry delay, then kept as failed and not redelivered", async (t) => {
	quiet(t);
	const dir = dataDir(t);
	const queue = openQueue("q", store(t, dir), { retryDelayMs: 40 });
	const calls = [];
	const exhausted = [];
	queue.setConsumer(async () => { calls.push(Date.now()); throw new Error("provider down"); }, { onExhausted: async (body, error) => { exhausted.push([body, error.message]); } });
	await queue.send({ id: "doomed" });
	await until(() => exhausted.length === 1);
	assert.equal(calls.length, 4, "one delivery and three retries");
	for (let i = 1; i < calls.length; i += 1) assert.ok(calls[i] - calls[i - 1] >= 35, `retry ${i} waited ${calls[i] - calls[i - 1]} ms`);
	assert.deepEqual(exhausted, [[{ id: "doomed" }, "provider down"]]);
	const [row] = rows(dir);
	assert.equal(row.state, "failed");
	assert.equal(row.attempts, 4);
	assert.match(row.error, /provider down/);
	assert.deepEqual((await queue.metrics()), { backlogCount: 0 });
	await queue.stop();

	const again = openQueue("q", store(t, dir), { retryDelayMs: 40 });
	let redelivered = 0;
	again.setConsumer(async () => { redelivered += 1; });
	await new Promise((resolve) => setTimeout(resolve, 50));
	assert.equal(redelivered, 0);
	await again.stop();
});

test("the retry count survives a restart", async (t) => {
	quiet(t);
	const dir = dataDir(t);
	const first = openQueue("q", store(t, dir), { retryDelayMs: 10_000 });
	let failures = 0;
	first.setConsumer(async () => { failures += 1; throw new Error("nope"); });
	await first.send({ id: "j" });
	await until(() => failures === 1 && rows(dir)[0].run_at > Date.now());
	await first.stop();
	assert.equal(rows(dir)[0].attempts, 1);

	// Make the retry due, then let it keep failing in a new process: three more deliveries, not four.
	const db = new Database(join(dir, "queue.sqlite"));
	db.prepare("UPDATE jobs SET run_at = 0").run();
	db.close();
	const second = openQueue("q", store(t, dir), { retryDelayMs: 10 });
	let more = 0;
	second.setConsumer(async () => { more += 1; throw new Error("nope"); });
	await until(() => rows(dir)[0].state === "failed");
	assert.equal(more, 3);
	await second.stop();
});

test("a job that was in flight at every allowed attempt is failed at boot without another delivery", async (t) => {
	quiet(t);
	const dir = dataDir(t);
	const first = openQueue("q", store(t, dir));
	await first.send({ id: "poison" });
	const db = new Database(join(dir, "queue.sqlite"));
	db.prepare("UPDATE jobs SET attempts = 4").run(); // four deliveries started, none finished
	db.close();
	let delivered = 0;
	const exhausted = [];
	first.setConsumer(async () => { delivered += 1; }, { onExhausted: async (body) => { exhausted.push(body); } });
	await until(() => exhausted.length === 1);
	assert.equal(delivered, 0);
	const [row] = rows(dir);
	assert.equal(row.state, "failed");
	assert.match(row.error, /interrupted/);
	await first.stop();
});

test("metrics().backlogCount counts unfinished jobs of that queue only", async (t) => {
	const dir = dataDir(t);
	const opened = store(t, dir);
	const inbound = openQueue("inbound", opened);
	const outbound = openQueue("outbound", opened);
	await inbound.send({ n: 1 });
	await inbound.sendBatch([{ body: { n: 2 }, delaySeconds: 60 }]);
	await outbound.send({ n: 3 });
	assert.deepEqual(await inbound.metrics(), { backlogCount: 2 });
	assert.deepEqual(await outbound.metrics(), { backlogCount: 1 });
	let release;
	inbound.setConsumer(() => new Promise((resolve) => { release = resolve; }));
	await until(() => release);
	assert.deepEqual(await inbound.metrics(), { backlogCount: 2 }, "a job being delivered is still in the backlog");
	release();
	await until(() => rows(dir).length === 2);
	assert.deepEqual(await inbound.metrics(), { backlogCount: 1 });
	await inbound.stop();
});

test("stop() waits for running jobs and leaves pending ones on disk", async (t) => {
	const dir = dataDir(t);
	const queue = openQueue("q", store(t, dir));
	let finished = false;
	let started = false;
	queue.setConsumer(async (body) => {
		if (body.id !== "running") return;
		started = true;
		await new Promise((resolve) => setTimeout(resolve, 60));
		finished = true;
	});
	await queue.send({ id: "running" });
	await queue.send({ id: "later" }, { delaySeconds: 60 });
	await until(() => started);
	await queue.stop();
	assert.equal(finished, true, "stop() resolved only after the running job finished");
	const left = rows(dir);
	assert.deepEqual(left.map((row) => JSON.parse(row.body).id), ["later"]);
	assert.equal(left[0].state, "pending");
	await queue.send({ id: "after-stop" });
	assert.equal(rows(dir).length, 2, "a job sent while shutting down is kept for the next boot");
});

test("an IMAP password never reaches the log, and a failed row keeps neither it nor it in the error", async (t) => {
	const logged = [];
	t.mock.method(console, "error", (...args) => { logged.push(args); });
	const dir = dataDir(t);
	const queue = openQueue("q", store(t, dir), { maxRetries: 0 });
	const secret = "hunter2-very-secret";
	let done = false;
	queue.setConsumer(async () => { throw new Error(`LOGIN failed for user with password ${secret}`); }, { onExhausted: async () => { done = true; } });
	await queue.send({ kind: "import.run", jobId: "j", imapPassword: secret });
	await until(() => done);
	await queue.stop();
	const text = JSON.stringify(logged.map((args) => args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))));
	assert.ok(logged.length >= 2);
	assert.ok(!text.includes(secret), text);
	assert.match(text, /\[redacted\]/);
	const [row] = rows(dir);
	assert.equal(row.state, "failed");
	assert.ok(!row.error.includes(secret));
	assert.match(row.error, /password \[redacted\]/);
	assert.deepEqual(JSON.parse(row.body), { kind: "import.run", jobId: "j" }, "the kept row drops the password");
});

test("a consumer that sends synchronously does not get a due job twice", async (t) => {
	const dir = dataDir(t);
	const opened = store(t, dir);
	const seed = openQueue("q", opened);
	await seed.sendBatch([{ body: { id: "a" } }, { body: { id: "b" } }, { body: { id: "c" } }]);
	const queue = openQueue("q", opened);
	const seen = [];
	queue.setConsumer((body) => {
		seen.push(body.id);
		if (body.id === "a") void queue.send({ id: "child" }); // before the consumer's first await
		return Promise.resolve();
	});
	await until(() => rows(dir).length === 0);
	await queue.stop();
	assert.deepEqual([...seen].sort(), ["a", "b", "c", "child"]);
});

test("a backoff is computed per attempt, and an interrupted attempt waits for its turn after a restart", async (t) => {
	quiet(t);
	const dir = dataDir(t);
	let now = 1_000_000;
	const delays = [];
	const options = { maxRetries: 12, retryDelayMs: (attempt) => { delays.push(attempt); return attempt * 60_000; } };
	const first = openQueue("q", store(t, dir, { now: () => now }), options);
	let calls = 0;
	first.setConsumer(async () => { calls += 1; throw new Error("database is locked"); });
	await first.send({ id: "mail" });
	await until(() => calls === 1 && rows(dir)[0].run_at === now + 60_000);
	assert.equal(rows(dir)[0].state, "pending");
	await first.stop();

	now += 60_000;
	const second = openQueue("q", store(t, dir, { now: () => now }), options);
	second.setConsumer(() => new Promise(() => undefined));
	await until(() => rows(dir)[0].attempts === 2);
	// The process dies here: the row already holds the time of the next try.
	assert.equal(rows(dir)[0].run_at, now + 120_000);
	assert.ok(delays.includes(1) && delays.includes(2));
});

test("the self-hosted inbound queue uses the inbound backoff", async () => {
	const source = readFileSync(join(root, "server/runtime/env.ts"), "utf8");
	assert.match(source, /openQueue\("mailflare-inbound", queueStore, \{ maxRetries: INBOUND_MAX_RETRIES, retryDelayMs:/);
});

test("a job out of retries reaches the exhausted hook once, also when its last attempt killed the process", async (t) => {
	quiet(t);
	const dir = dataDir(t);
	const seen = [];
	const onExhausted = async (body, error) => { seen.push([body.id, error.message]); };
	const options = { maxRetries: 1, retryDelayMs: () => 0 };
	const first = openQueue("q", store(t, dir), options);
	first.setConsumer(async () => { throw new Error("database is locked"); }, { onExhausted });
	await first.send({ id: "mail" });
	await until(() => seen.length === 1);
	assert.deepEqual(seen[0], ["mail", "database is locked"]);
	assert.equal(rows(dir)[0].state, "failed");
	await first.stop();

	const db = new Database(join(dir, "queue.sqlite"));
	db.prepare("UPDATE jobs SET state = 'pending', run_at = 0, attempts = 2").run();
	db.close();
	const second = openQueue("q", store(t, dir), options);
	let delivered = 0;
	second.setConsumer(async () => { delivered += 1; }, { onExhausted });
	await until(() => seen.length === 2);
	assert.equal(delivered, 0);
	assert.equal(rows(dir)[0].state, "failed");
});

test("the self-hosted server sets exhausted inbound mail aside under dead/", () => {
	const source = readFileSync(join(root, "server/index.ts"), "utf8");
	assert.match(source, /inboundQueue\.setConsumer\([\s\S]*?onExhausted: async \(body, error\)[\s\S]*?deadLetterInboundMail\(env, body, error\)[\s\S]*?outboundQueue\.setConsumer/);
});
