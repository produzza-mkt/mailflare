import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// rc2 P4, finding B5: a pending `import.run` job kept the user's external IMAP password in clear text in
// <DATA_DIR>/queue.sqlite. With MCP_ENCRYPTION_KEY set it is now sealed (AES-256-GCM) before the row is written and
// opened only when the job is delivered; a job written before the change (clear text) still runs.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-rc2-queue-secret-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "server/runtime/queue.ts")],
	outfile: join(outDir, "queue.mjs"), bundle: true, platform: "node", format: "esm", target: "node22", packages: "external", logLevel: "silent",
});
const { openQueue, openQueueStore } = await import(pathToFileURL(join(outDir, "queue.mjs")).href);
const Database = createRequire(import.meta.url)("better-sqlite3");

const dirs = [];
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });
function dataDir() {
	const dir = mkdtempSync(join(tmpdir(), "mailflare-queue-secret-"));
	dirs.push(dir);
	return dir;
}
function store(t, dir, options) {
	const opened = openQueueStore(dir, options);
	t.after(() => { if (opened.db.open) opened.close(); });
	return opened;
}
function rows(dir) {
	const db = new Database(join(dir, "queue.sqlite"), { readonly: true });
	try { return db.prepare("SELECT * FROM jobs ORDER BY id").all(); } finally { db.close(); }
}
/** Every byte of the database files, the WAL included, as text. */
function onDisk(dir) {
	return ["queue.sqlite", "queue.sqlite-wal"].map((name) => { try { return readFileSync(join(dir, name)).toString("latin1"); } catch { return ""; } }).join("");
}
async function until(condition, timeoutMs = 2000) {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error("timed out waiting");
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

const KEY = "an-encryption-key-of-enough-length";
const PASSWORD = "imap-password-that-must-not-be-stored-9f3k";

test("payload gravado não contém a senha: the queued body holds a sealed password and the consumer gets the clear one", async (t) => {
	const dir = dataDir();
	const queue = openQueue("mailflare-agent", store(t, dir, { secretKey: KEY }));
	await queue.send({ kind: "import.run", jobId: "j1", imapPassword: PASSWORD });
	await queue.sendBatch([{ body: { kind: "import.run", jobId: "j2", imapPassword: PASSWORD } }]);
	const stored = rows(dir);
	assert.equal(stored.length, 2);
	for (const row of stored) {
		assert.ok(!row.body.includes(PASSWORD), `the row does not hold the password: ${row.body}`);
		const body = JSON.parse(row.body);
		assert.equal(body.kind, "import.run");
		assert.equal(typeof body.imapPassword, "object", "the password is a sealed envelope");
	}
	assert.ok(!onDisk(dir).includes(PASSWORD), "nor does any byte of the database files");
	const received = [];
	queue.setConsumer(async (body) => void received.push(body));
	await until(() => received.length === 2);
	assert.deepEqual(received.map((body) => body.imapPassword), [PASSWORD, PASSWORD]);
	assert.deepEqual(received.map((body) => body.jobId).sort(), ["j1", "j2"]);
	await queue.stop();
});

test("job antigo em claro ainda roda: a row written before the change is delivered with its password", async (t) => {
	const dir = dataDir();
	const first = store(t, dir);
	first.db.prepare("INSERT INTO jobs (queue, body, run_at, created_at) VALUES ('mailflare-agent', ?, 0, 0)").run(JSON.stringify({ kind: "import.run", jobId: "old", imapPassword: PASSWORD }));
	first.close();
	const queue = openQueue("mailflare-agent", store(t, dir, { secretKey: KEY }));
	const received = [];
	queue.setConsumer(async (body) => void received.push(body));
	await until(() => received.length === 1);
	assert.equal(received[0].imapPassword, PASSWORD);
	await queue.stop();
});

test("a sealed password that cannot be opened (the key changed) fails the job without delivering it or logging a secret", async (t) => {
	const dir = dataDir();
	const writer = openQueue("mailflare-agent", store(t, dir, { secretKey: KEY }));
	await writer.send({ kind: "import.run", jobId: "j1", imapPassword: PASSWORD });
	const errors = [];
	t.mock.method(console, "error", (...args) => void errors.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" ")));
	const other = store(t, dir, { secretKey: "a-different-key-of-enough-length" });
	const queue = openQueue("mailflare-agent", other, { maxRetries: 0 });
	const received = [];
	queue.setConsumer(async (body) => void received.push(body));
	await until(() => rows(dir)[0]?.state === "failed");
	assert.equal(received.length, 0, "the consumer never sees a job without its password");
	const [row] = rows(dir);
	assert.ok(!row.body.includes("imapPassword"), "the kept row has no password field");
	assert.match(row.error, /cannot be opened|decrypt/i);
	for (const line of errors) assert.ok(!line.includes(PASSWORD), line);
	await queue.stop();
});

test("without a key (or with a short one) the password is kept as before, and the operator is warned once", async (t) => {
	const dir = dataDir();
	const warnings = [];
	t.mock.method(console, "warn", (...args) => void warnings.push(args.join(" ")));
	const queue = openQueue("mailflare-agent", store(t, dir, { secretKey: "short" }));
	await queue.send({ kind: "import.run", jobId: "j1", imapPassword: PASSWORD });
	await queue.send({ kind: "import.run", jobId: "j2", imapPassword: PASSWORD });
	assert.equal(JSON.parse(rows(dir)[0].body).imapPassword, PASSWORD);
	assert.equal(warnings.filter((line) => line.includes("MCP_ENCRYPTION_KEY")).length, 1, warnings.join("\n"));
	await queue.send({ kind: "other", n: 1 });
	assert.deepEqual(JSON.parse(rows(dir)[2].body), { kind: "other", n: 1 }, "bodies without a password are stored as they are");
});
