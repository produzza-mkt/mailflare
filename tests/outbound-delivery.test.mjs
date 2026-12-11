import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Fork (docs/outbound-delivery.md): outbound retry semantics, leases and the delivery sweep, against scripted fake
// providers. The Resend fake is a real HTTP server on loopback (so network error shapes are undici's own) that keeps
// Resend's idempotency rules: a repeated key with the same body answers the stored result without sending again,
// with another body 409 invalid_idempotent_request.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-outbound-delivery-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	entryPoints: {
		send: join(root, "src/lib/email/send.ts"),
		sweep: join(root, "src/lib/email/outbound-sweep.ts"),
		delivery: join(root, "src/lib/email/outbound-delivery.ts"),
		outcome: join(root, "src/lib/email/outbound-outcome.ts"),
		usage: join(root, "src/lib/email/outbound-usage.ts"),
		failover: join(root, "src/lib/email/outbound-failover.ts"),
		sesTenant: join(root, "src/lib/aws/ses-tenant.ts"),
		ceiling: join(root, "src/lib/email/outbound-ceiling.ts"),
		errorStatus: join(root, "src/app/api/send/error-utils.ts"),
		database: join(root, "server/runtime/sqlite-database.ts"),
		migrate: join(root, "server/runtime/migrate.ts"),
		queue: join(root, "server/runtime/queue.ts"),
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
const send = await load("send");
const { sweepOutboundDeliveries } = await load("sweep");
const delivery = await load("delivery");
const outcome = await load("outcome");
const usage = await load("usage");
const failover = await load("failover");
const sesTenant = await load("sesTenant");
const ceiling = await load("ceiling");
const { getSendErrorStatus } = await load("errorStatus");
const { SqliteDatabase } = await load("database");
const { applyMigrations } = await load("migrate");
const { openQueueStore, openQueue } = await load("queue");
const seconds = (ms = Date.now()) => Math.floor(ms / 1000);

// Nothing leaves the process: only the loopback fakes answer (the send path also looks up recipient avatars).
const processFetch = globalThis.fetch;
globalThis.fetch = (url, init) => String(url).startsWith("http://127.0.0.1") ? processFetch(url, init) : Promise.resolve(new Response("{}", { status: 404 }));
after(() => { globalThis.fetch = processFetch; });

// Quiet the expected warnings of failing attempts; errors still show.
const warn = console.warn;
console.warn = () => {};
after(() => { console.warn = warn; });

/** A Resend-compatible server whose answers are scripted per request. */
async function fakeResend(t, script = []) {
	const state = { requests: [], delivered: [], keys: new Map() };
	const server = createServer((req, res) => {
		let raw = "";
		req.on("data", (chunk) => { raw += chunk; });
		req.on("end", () => {
			if (req.url === "/usage") { res.writeHead(state.usage ? 200 : 401, { "content-type": "application/json" }); res.end(JSON.stringify(state.usage ?? { name: "restricted_api_key" })); return; }
			const key = req.headers["idempotency-key"];
			state.requests.push({ key, body: raw });
			const action = typeof script === "function" ? script(state.requests.length) : (script.shift() ?? "accept");
			const answer = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
			const take = () => {
				// Resend's idempotency: the same key and body give the stored answer and send nothing.
				const known = key && state.keys.get(key);
				if (known) return known.body === raw ? { id: known.id, replay: true } : { conflict: true };
				const id = `re_${state.delivered.length + 1}`;
				state.delivered.push({ key, body: raw, id });
				if (key) state.keys.set(key, { body: raw, id });
				return { id };
			};
			if (action === "accept") {
				const taken = take();
				if (taken.conflict) return answer(409, { name: "invalid_idempotent_request", message: "body changed" });
				return answer(200, { id: taken.id });
			}
			if (action.accept) {
				const taken = take();
				res.writeHead(200, { "content-type": "application/json", ...action.headers });
				return res.end(JSON.stringify({ id: taken.id }));
			}
			if (action === "accept-then-reset") { take(); req.socket.destroy(); return; }
			if (action === "accept-reset-mid-body") { take(); res.writeHead(200, { "content-type": "application/json" }); res.write("{\"id\":\"re_"); setTimeout(() => res.socket.destroy(), 10); return; }
			if (action === "reset") { req.socket.destroy(); return; }
			if (action === "stall") return; // never answers; the client times out
			answer(action.status, { name: action.name ?? "", message: action.message ?? `fake ${action.status}` }, action.retryAfter ? { "retry-after": action.retryAfter } : {});
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }));
	return { ...state, state, url: `http://127.0.0.1:${server.address().port}` };
}

/** A loopback port nothing listens on. */
const closedPort = () => new Promise((resolve) => { const server = createNetServer().listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(() => resolve(port)); }); });

async function createFixture(t, { provider = "resend", resendUrl = "http://127.0.0.1:1", email, dbFile } = {}) {
	const database = new SqliteDatabase(dbFile ?? join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const raw = database.db;
	const now = seconds();
	if (!raw.prepare("SELECT 1 FROM users WHERE id = 'u1'").get()) {
		raw.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)").run(now);
		raw.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', ?, ?)").run(provider, now);
		raw.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
		raw.prepare("INSERT INTO webhooks (id, user_id, url, secret, events, enabled, max_attempts, created_at) VALUES ('wh1', 'u1', 'http://hooks.test/x', 's', ?, 1, 1, ?)")
			.run(JSON.stringify(["message.outbound", "message.failed", "outbound.quota"]), now);
		raw.prepare("UPDATE users SET role = 'admin' WHERE id = 'u1'").run();
	}
	const queued = [];
	const sent = [];
	const env = {
		DB: database,
		BUCKET: { put: async () => undefined, get: async () => null, delete: async () => undefined, head: async () => null },
		EMAIL: email ?? { send: async (message) => { sent.push(message); return { messageId: `<cf-${sent.length}@example.com>` }; } },
		OUTBOUND_QUEUE: { send: async (message, options) => { queued.push({ message, options }); } },
		RESEND_API_KEY: "re_test",
		RESEND_BASE_URL: resendUrl,
		AWS_ACCESS_KEY_ID: "AKIDEXAMPLE",
		AWS_SECRET_ACCESS_KEY: "secret",
		AWS_REGION: "eu-west-1",
	};
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Quarterly report", text: "hello", ...overrides });
	const job = () => raw.prepare("SELECT * FROM outbound_jobs ORDER BY created_at DESC LIMIT 1").get();
	const row = (jobId) => raw.prepare("SELECT * FROM outbound_delivery WHERE job_id = ?").get(jobId ?? job().id);
	const message = (id) => raw.prepare("SELECT status, provider_message_id FROM messages WHERE id = ?").get(id);
	const quotaHooks = () => raw.prepare("SELECT payload FROM webhook_deliveries WHERE event_type = 'outbound.quota'").all().map((r) => JSON.parse(r.payload).data);
	const failedHooks = () => raw.prepare("SELECT payload FROM webhook_deliveries WHERE event_type = 'message.failed'").all().map((r) => JSON.parse(r.payload).data);
	/** Pretends the retry time has come. */
	const makeDue = (jobId) => raw.prepare("UPDATE outbound_delivery SET next_attempt_at = ? WHERE job_id = ?").run(seconds() - 1, jobId ?? job().id);
	const wakeFor = (jobId) => {
		const r = row(jobId);
		return { kind: "email.scheduled", jobId: r.job_id, messageId: r.message_id, scheduledAt: new Date(r.next_attempt_at * 1000).toISOString() };
	};
	return { env, raw, queued, sent, input, job, row, message, failedHooks, quotaHooks, makeDue, wakeFor, database };
}

// ---- classification and schedule ----

test("provider outcomes are classified as accepted, permanent, temporary or ambiguous", () => {
	const { classifyProviderError: c, ProviderHttpError: E } = outcome;
	assert.equal(c(new E("bad", 422, "validation_error")).kind, "permanent");
	assert.equal(c(new E("unverified", 403, "validation_error")).kind, "permanent");
	const rate = c(new E("slow down", 429, "rate_limit_exceeded", 7000));
	assert.deepEqual([rate.kind, rate.scope, rate.retryAfterMs], ["temporary", "rate", 7000]);
	const daily = c(new E("quota", 429, "daily_quota_exceeded"), Date.UTC(2026, 11, 11, 15));
	assert.deepEqual([daily.kind, daily.scope, daily.resetAt], ["temporary", "quota", Date.UTC(2026, 11, 12)]);
	assert.equal(c(new E("quota", 429, "monthly_quota_exceeded"), Date.UTC(2026, 11, 11)).resetAt, Date.UTC(2027, 0, 1));
	assert.equal(c(new E("down", 503, "service_unavailable")).kind, "temporary");
	assert.equal(c(new E("key", 401, "validation_error")).scope, "account");
	assert.equal(c(new E("busy", 409, "concurrent_idempotent_requests")).kind, "ambiguous");
	assert.equal(c(new E("changed", 409, "invalid_idempotent_request")).final, true);
	// SES (AwsError carries status and code).
	const aws = (status, code) => Object.assign(new Error(code), { status, code });
	assert.equal(c(aws(429, "TooManyRequestsException")).scope, "rate");
	assert.equal(c(aws(400, "LimitExceededException")).scope, "quota");
	assert.equal(c(aws(400, "SendingPausedException")).scope, "account");
	assert.equal(c(aws(400, "MessageRejected")).kind, "permanent");
	assert.equal(c(aws(400, "MailFromDomainNotVerifiedException")).kind, "permanent");
	// SMTP relay (nodemailer shapes).
	assert.equal(c(Object.assign(new Error("550 no such user"), { code: "EENVELOPE", responseCode: 550, command: "RCPT TO" })).kind, "permanent");
	assert.equal(c(Object.assign(new Error("421 busy"), { code: "EENVELOPE", responseCode: 421, command: "RCPT TO" })).kind, "temporary");
	assert.equal(c(Object.assign(new Error("refused"), { code: "ECONNECTION", command: "CONN" })).kind, "temporary");
	assert.equal(c(Object.assign(new Error("timeout"), { code: "ETIMEDOUT", command: "MAIL FROM" })).kind, "temporary");
	assert.equal(c(Object.assign(new Error("timeout"), { code: "ETIMEDOUT", command: "DATA" })).kind, "ambiguous");
	assert.equal(c(Object.assign(new Error("closed"), { code: "ESOCKET" })).kind, "ambiguous");
	// Cloudflare binding.
	assert.equal(c(Object.assign(new Error("x"), { code: "E_RECIPIENT_SUPPRESSED" })).kind, "permanent");
	assert.equal(c(Object.assign(new Error("x"), { code: "E_RATE_LIMIT_EXCEEDED" })).kind, "temporary");
	// fetch: refused before sending vs broken after.
	assert.equal(c(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) })).kind, "temporary");
	assert.equal(c(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "UND_ERR_CONNECT_TIMEOUT" }) })).kind, "temporary");
	assert.equal(c(new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" }) })).kind, "ambiguous");
	assert.equal(c(new DOMException("timed out", "TimeoutError")).kind, "ambiguous");
	assert.equal(c(new Error("something odd")).kind, "ambiguous");
	assert.equal(outcome.parseRetryAfter("120"), 120_000);
	assert.equal(outcome.parseRetryAfter(new Date(Date.now() + 60_000).toUTCString()) > 50_000, true);
});

test("the retry schedule doubles from 30 seconds to an hour, with bounded jitter, inside the window", () => {
	const fixed = (failures) => delivery.retryDelayMs(failures, () => 0.5);
	assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 20].map(fixed), [30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]);
	assert.equal(delivery.retryDelayMs(1, () => 0), 24_000);
	assert.equal(delivery.retryDelayMs(1, () => 1), 36_000);
	assert.equal(delivery.retryWindowMs({}), 24 * 3_600_000);
	assert.equal(delivery.retryWindowMs({ OUTBOUND_RETRY_HOURS: "6" }), 6 * 3_600_000);
	assert.equal(delivery.retryWindowMs({ OUTBOUND_RETRY_HOURS: "500" }), 72 * 3_600_000);
	// About thirty attempts over the default day.
	let total = 0;
	let attempts = 0;
	while (total < 24 * 3_600_000) total += fixed(++attempts);
	assert.ok(attempts > 25 && attempts < 35, `attempts ${attempts}`);
});

// ---- A: temporary failures are delivered later, once ----

test("a 429 on an immediate send is not an error: the message waits, then goes out once with the same body and key", async (t) => {
	const resend = await fakeResend(t, [{ status: 429, name: "rate_limit_exceeded" }, "accept"]);
	const f = await createFixture(t, { resendUrl: resend.url });
	const result = await send.sendEmail(f.env, f.input());
	assert.equal(result.retrying, true);
	assert.match(result.deliveryNote, /fake 429/);
	const job = f.job();
	assert.equal(job.status, "retrying");
	assert.equal(f.message(result.messageId).status, "queued");
	const row = f.row();
	assert.equal(row.state, "retrying");
	assert.equal(row.attempts, 1);
	const wait = row.next_attempt_at - seconds();
	assert.ok(wait >= 20 && wait <= 40, `first retry in ${wait}s`);
	assert.equal(f.queued.at(-1).message.jobId, job.id);
	assert.deepEqual(f.failedHooks(), []);

	// The queue's wake-up arrives early: nothing is sent.
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(resend.requests.length, 1);

	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.job().status, "sent");
	assert.equal(f.message(result.messageId).status, "sent");
	assert.equal(f.row().state, "sent");
	assert.equal(f.row().provider, "resend");
	assert.equal(resend.requests.length, 2);
	assert.equal(resend.delivered.length, 1);
	assert.equal(resend.requests[0].key, job.id);
	assert.equal(resend.requests[1].key, job.id);
	assert.equal(resend.requests[0].body, resend.requests[1].body, "every attempt sends the same body (Message-ID included)");
	assert.match(JSON.parse(resend.requests[0].body).headers["Message-ID"], /^<[^@]+@example\.com>$/);
	assert.deepEqual(f.failedHooks(), []);

	// A duplicate wake-up after the send does nothing.
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(resend.requests.length, 2);
});

test("Retry-After and a daily quota push the next attempt out; a permanent refusal fails at once, once", async (t) => {
	const resend = await fakeResend(t, [{ status: 429, name: "rate_limit_exceeded", retryAfter: "600" }, { status: 422, name: "validation_error", message: "Invalid `to` field" }]);
	const f = await createFixture(t, { resendUrl: resend.url });
	const first = await send.sendEmail(f.env, f.input());
	assert.ok(f.row().next_attempt_at - seconds() >= 595, "Retry-After respected");
	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.job().status, "failed");
	assert.equal(f.message(first.messageId).status, "failed");
	assert.equal(f.row().state, "failed");
	assert.deepEqual(f.failedHooks().map((hook) => hook.messageId), [first.messageId]);
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.failedHooks().length, 1);

	const quota = await fakeResend(t, [{ status: 429, name: "daily_quota_exceeded" }]);
	const g = await createFixture(t, { resendUrl: quota.url });
	await send.sendEmail(g.env, g.input());
	const midnight = new Date();
	midnight.setUTCHours(24, 0, 0, 0);
	assert.ok(g.row().next_attempt_at * 1000 >= Math.min(midnight.getTime(), g.row().deadline_at * 1000 - 1000), "waits for the quota reset (or the last try at the deadline)");
});

test("an immediate permanent refusal still throws to the caller and fires message.failed once", async (t) => {
	const resend = await fakeResend(t, [{ status: 422, name: "validation_error", message: "Invalid `to` field" }]);
	const f = await createFixture(t, { resendUrl: resend.url });
	const error = await send.sendEmail(f.env, f.input()).catch((caught) => caught);
	assert.match(error.message, /Invalid `to` field/);
	// SMTP submission reads this to answer 554 rather than 451.
	assert.deepEqual(send.deliveryFailureOf(error), { providerAccepted: false, final: true });
	assert.equal(f.job().status, "failed");
	assert.equal(f.row().state, "failed");
	assert.equal(f.failedHooks().length, 1);
	assert.equal(resend.requests.length, 1);
});

test("the retry window ends in one final failure: message.failed fires exactly once", async (t) => {
	const resend = await fakeResend(t, () => ({ status: 503, name: "service_unavailable" }));
	const f = await createFixture(t, { resendUrl: resend.url });
	const result = await send.sendEmail(f.env, f.input());
	const jobId = f.job().id;
	for (let round = 0; round < 3; round += 1) {
		f.makeDue();
		await send.processOutboundQueue(f.env, f.wakeFor(jobId));
	}
	assert.equal(f.job().status, "retrying");
	assert.equal(f.failedHooks().length, 0, "no failure while retrying");
	// The window is nearly over: the next failure is the last.
	f.raw.prepare("UPDATE outbound_delivery SET deadline_at = ? WHERE job_id = ?").run(seconds() + 5, jobId);
	f.makeDue();
	await Promise.all([send.processOutboundQueue(f.env, f.wakeFor(jobId)), send.processOutboundQueue(f.env, f.wakeFor(jobId))]);
	await sweepOutboundDeliveries(f.env);
	assert.equal(f.job().status, "failed");
	assert.equal(f.message(result.messageId).status, "failed");
	assert.match(f.job().error, /Gave up after 5 attempts/);
	assert.equal(f.failedHooks().length, 1);
	assert.equal(f.failedHooks()[0].uncertain, undefined);
	assert.equal(resend.requests.length, 5);
});

test("a restart in the middle of the retry window continues from the queue file and the database", async (t) => {
	const dataDir = mkdtempSync(join(outDir, "data-"));
	const resend = await fakeResend(t, [{ status: 500 }, "accept"]);
	const dbFile = join(dataDir, "mailflare.sqlite");
	const f = await createFixture(t, { resendUrl: resend.url, dbFile });
	// First process: a durable queue on disk carries the wake-up.
	const store1 = openQueueStore(dataDir);
	const queue1 = openQueue("mailflare-outbound", store1);
	f.env.OUTBOUND_QUEUE = queue1;
	queue1.setConsumer((body) => send.processOutboundQueue(f.env, body));
	const result = await send.sendEmail(f.env, f.input());
	assert.equal(result.retrying, true);
	await queue1.stop();
	store1.close();

	// Second process, later: same files, the clock past the retry time.
	f.makeDue();
	const store2 = openQueueStore(dataDir, { now: () => Date.now() + 10 * 60_000 });
	t.after(() => store2.close());
	const queue2 = openQueue("mailflare-outbound", store2);
	f.env.OUTBOUND_QUEUE = queue2;
	const done = new Promise((resolve) => queue2.setConsumer(async (body) => { await send.processOutboundQueue(f.env, body); resolve(); }));
	await done;
	await queue2.stop();
	assert.equal(f.job().status, "sent");
	assert.equal(resend.delivered.length, 1);

	// A lost wake-up (queue file gone) is found by the sweep instead.
	const lost = await fakeResend(t, [{ status: 500 }, "accept"]);
	const g = await createFixture(t, { resendUrl: lost.url });
	await send.sendEmail(g.env, g.input());
	g.raw.prepare("UPDATE outbound_delivery SET next_attempt_at = ?").run(seconds() - 120);
	const swept = await sweepOutboundDeliveries(g.env);
	assert.equal(swept.resumed, 1);
	assert.equal(g.job().status, "sent");
	assert.equal(lost.delivered.length, 1);
});

// ---- A: the ambiguity rule ----

test("ambiguous on Resend: retried under the same idempotency key, delivered once", async (t) => {
	const resend = await fakeResend(t, ["accept-then-reset", "accept"]);
	const f = await createFixture(t, { resendUrl: resend.url });
	const result = await send.sendEmail(f.env, f.input());
	assert.equal(result.retrying, true);
	assert.equal(f.row().last_outcome, "ambiguous");
	assert.equal(f.row().ambiguous_provider, "resend");
	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.job().status, "sent");
	assert.equal(resend.requests.length, 2);
	assert.equal(resend.delivered.length, 1, "the provider sent it once");
});

test("a reset mid-response after a 2xx counts as accepted, not as a failure", async (t) => {
	const resend = await fakeResend(t, ["accept-reset-mid-body"]);
	const f = await createFixture(t, { resendUrl: resend.url });
	const result = await send.sendEmail(f.env, f.input());
	assert.equal(result.retrying, undefined);
	assert.equal(f.job().status, "sent");
	assert.equal(resend.delivered.length, 1);
});

test("a timeout after the request was sent is ambiguous; a refused connection is temporary", async (t) => {
	const resend = await fakeResend(t, ["stall", "accept"]);
	const realFetch = globalThis.fetch;
	globalThis.fetch = (url, init) => realFetch(url, { ...init, signal: AbortSignal.timeout(400) });
	t.after(() => { globalThis.fetch = realFetch; });
	const f = await createFixture(t, { resendUrl: resend.url });
	await send.sendEmail(f.env, f.input());
	assert.equal(f.row().last_outcome, "ambiguous");
	assert.match(f.row().last_error, /did not answer in time/);

	// Without the short timeout: refusing a connection takes Windows about two seconds.
	globalThis.fetch = realFetch;
	const g = await createFixture(t, { resendUrl: `http://127.0.0.1:${await closedPort()}` });
	await send.sendEmail(g.env, g.input());
	assert.equal(g.row().last_outcome, "temporary");
	assert.match(g.row().last_error, /ECONNREFUSED/);
});

test("Resend: an ambiguous attempt is retried only within 23 hours of it, then the job ends unconfirmed", async (t) => {
	const resend = await fakeResend(t, () => "reset");
	const f = await createFixture(t, { resendUrl: resend.url });
	await send.sendEmail(f.env, f.input());
	const jobId = f.job().id;
	f.raw.prepare("UPDATE outbound_delivery SET ambiguous_since = ? WHERE job_id = ?").run(seconds() - 23 * 3600 + 5, jobId);
	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor(jobId));
	assert.equal(f.job().status, "failed");
	assert.equal(f.row(jobId).state, "unconfirmed");
	assert.deepEqual(f.failedHooks().map((hook) => hook.uncertain), [true]);
});

test("ambiguous on a provider without idempotency (SES, Cloudflare): never sent again, ends unconfirmed and visible", async (t) => {
	// SES: the request is sent and the connection breaks before an answer.
	const realFetch = globalThis.fetch;
	const sesCalls = [];
	globalThis.fetch = async (url, init) => {
		if (String(url).includes("amazonaws.com")) {
			sesCalls.push(JSON.parse(init.body));
			throw new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
		}
		return realFetch(url, init);
	};
	t.after(() => { globalThis.fetch = realFetch; });
	const f = await createFixture(t, { provider: "ses" });
	const result = await send.sendEmail(f.env, f.input());
	assert.equal(result.unconfirmed, true);
	assert.equal(f.job().status, "failed");
	assert.equal(f.row().state, "unconfirmed");
	assert.match(f.row().last_error, /may have delivered it/);
	assert.deepEqual(f.failedHooks().map((hook) => hook.uncertain), [true]);
	await sweepOutboundDeliveries(f.env);
	assert.equal(sesCalls.length, 1);

	// Cloudflare binding: an unknown error is ambiguous too.
	let calls = 0;
	const g = await createFixture(t, { provider: "cloudflare", email: { send: async () => { calls += 1; throw new Error("network connection lost"); } } });
	const second = await send.sendEmail(g.env, g.input());
	assert.equal(second.unconfirmed, true);
	assert.equal(calls, 1);
});

// ---- B: leases and the sweep ----

function insertSendingJob(f, { jobId = `job_${crypto.randomUUID()}`, lease = "expired", callStarted = false, provider = "resend", withRow = true } = {}) {
	const now = seconds();
	const messageId = `msg_${crypto.randomUUID()}`;
	f.raw.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES (?, 'u1', 'mb1', 'outbound', 'kevin@example.com', 'anna@example.org', 's', 'queued', 1, ?)").run(messageId, now);
	const payload = JSON.stringify({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: ["anna@example.org"], cc: [], bcc: [], subject: "s", text: "t" });
	f.raw.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES (?, 'u1', ?, 'sending', ?, ?, ?)").run(jobId, messageId, payload, now - 3600, now - 3600);
	if (withRow) {
		f.raw.prepare("INSERT INTO outbound_delivery (job_id, message_id, state, attempts, lease_owner, lease_expires_at, call_started_at, provider, first_attempt_at, deadline_at, updated_at) VALUES (?, ?, 'sending', ?, 'dead-worker', ?, ?, ?, ?, ?, ?)")
			.run(jobId, messageId, callStarted ? 1 : 0, lease === "expired" ? now - 60 : now + 600, callStarted ? now - 3600 : null, callStarted ? provider : null, now - 3600, now + 20 * 3600, now - 3600);
	}
	return { jobId, messageId };
}

test("a stale sending lease is taken over: not yet at the provider means retry, at Resend means retry with the key", async (t) => {
	const resend = await fakeResend(t, () => "accept");
	const f = await createFixture(t, { resendUrl: resend.url });
	const fresh = insertSendingJob(f, { lease: "live" });
	const notCalled = insertSendingJob(f);
	const calledResend = insertSendingJob(f, { callStarted: true, provider: "resend" });
	const swept = await sweepOutboundDeliveries(f.env);
	assert.equal(swept.reclaimed, 2);
	assert.equal(f.row(fresh.jobId).lease_owner, "dead-worker", "a live lease is left alone");
	assert.equal(f.row(notCalled.jobId).state, "retrying");
	assert.equal(f.row(notCalled.jobId).ambiguous_since, null);
	assert.equal(f.row(calledResend.jobId).state, "retrying");
	assert.ok(f.row(calledResend.jobId).ambiguous_since);
	for (const { jobId } of [notCalled, calledResend]) {
		f.makeDue(jobId);
		await send.processOutboundQueue(f.env, f.wakeFor(jobId));
		assert.equal(f.raw.prepare("SELECT status FROM outbound_jobs WHERE id = ?").get(jobId).status, "sent");
	}
});

test("a stale lease after an SES call, or from before this feature (no row), ends unconfirmed without resending", async (t) => {
	const f = await createFixture(t, { provider: "ses" });
	const ses = insertSendingJob(f, { callStarted: true, provider: "ses" });
	const legacy = insertSendingJob(f, { withRow: false });
	const swept = await sweepOutboundDeliveries(f.env);
	assert.equal(swept.reclaimed, 2);
	for (const { jobId, messageId } of [ses, legacy]) {
		assert.equal(f.row(jobId).state, "unconfirmed");
		assert.equal(f.raw.prepare("SELECT status FROM messages WHERE id = ?").get(messageId).status, "failed");
	}
	assert.equal(f.failedHooks().length, 2);
	assert.ok(f.failedHooks().every((hook) => hook.uncertain));
});

test("two sweepers racing for one stale lease: exactly one takes it", async (t) => {
	const f = await createFixture(t, { provider: "ses" });
	const { jobId } = insertSendingJob(f, { callStarted: true, provider: "ses" });
	const results = await Promise.all([sweepOutboundDeliveries(f.env), sweepOutboundDeliveries(f.env), sweepOutboundDeliveries(f.env)]);
	assert.equal(results.reduce((total, result) => total + result.reclaimed, 0), 1);
	assert.equal(f.row(jobId).state, "unconfirmed");
	assert.equal(f.failedHooks().length, 1);
});

test("two workers racing for one due job: the provider is called once", async (t) => {
	let release;
	const gate = new Promise((resolve) => { release = resolve; });
	const resend = await fakeResend(t, [{ status: 500 }, "accept", "accept", "accept"]);
	const f = await createFixture(t, { resendUrl: resend.url });
	await send.sendEmail(f.env, f.input());
	f.makeDue();
	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => { await gate; return realFetch(url, init); };
	t.after(() => { globalThis.fetch = realFetch; });
	const wake = f.wakeFor();
	const racing = [send.processOutboundQueue(f.env, wake), send.processOutboundQueue(f.env, wake), sweepOutboundDeliveries(f.env, new Date(Date.now() + 120_000))];
	await new Promise((resolve) => setTimeout(resolve, 50));
	release();
	await Promise.all(racing);
	assert.equal(f.job().status, "sent");
	assert.equal(resend.requests.length, 2, "one failed attempt and one delivery");
	assert.equal(resend.delivered.length, 1);
});

test("an immediate send interrupted before its claim is started by the sweep", async (t) => {
	const resend = await fakeResend(t, () => "accept");
	const f = await createFixture(t, { resendUrl: resend.url });
	const now = seconds();
	f.raw.prepare("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, created_at) VALUES ('m-un', 'u1', 'mb1', 'outbound', 'kevin@example.com', 'anna@example.org', 's', 'queued', 1, ?)").run(now);
	f.raw.prepare("INSERT INTO outbound_jobs (id, user_id, message_id, status, payload, created_at, updated_at) VALUES ('j-un', 'u1', 'm-un', 'queued', ?, ?, ?)")
		.run(JSON.stringify({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: ["anna@example.org"], subject: "s", text: "t" }), now - 600, now - 600);
	const swept = await sweepOutboundDeliveries(f.env);
	assert.equal(swept.kicked, 1);
	assert.equal(f.raw.prepare("SELECT status FROM outbound_jobs WHERE id = 'j-un'").get().status, "sent");
	assert.equal(resend.delivered.length, 1);
});

test("one tenant's provider outage does not touch another tenant's mail (each runtime has its own database)", async (t) => {
	const down = await fakeResend(t, () => ({ status: 503 }));
	const up = await fakeResend(t, () => "accept");
	const a = await createFixture(t, { resendUrl: down.url });
	const b = await createFixture(t, { resendUrl: up.url });
	for (let index = 0; index < 3; index += 1) await send.sendEmail(a.env, a.input({ subject: `a${index}` }));
	a.raw.prepare("UPDATE outbound_jobs SET status = 'sending'").run();
	a.raw.prepare("UPDATE outbound_delivery SET state = 'sending', lease_expires_at = ?, call_started_at = ?").run(seconds() - 10, seconds() - 1000);
	await sweepOutboundDeliveries(a.env);
	const result = await send.sendEmail(b.env, b.input());
	assert.equal(result.retrying, undefined);
	assert.equal(b.job().status, "sent");
	assert.equal(b.raw.prepare("SELECT count(*) AS n FROM outbound_delivery WHERE state != 'sent'").get().n, 0);
});

// ---- D: usage counters and quota alerts ----

test("accepted sends are counted per provider, day and month, in messages and recipients", async (t) => {
	const resend = await fakeResend(t, () => "accept");
	const f = await createFixture(t, { resendUrl: resend.url });
	await send.sendEmail(f.env, f.input());
	await send.sendEmail(f.env, f.input({ cc: "bob@example.org, carl@example.org" }));
	const rows = f.raw.prepare("SELECT period, provider, messages, recipients FROM outbound_usage ORDER BY period").all();
	const today = new Date().toISOString();
	assert.deepEqual(rows.map((row) => ({ ...row })), [
		{ period: `d:${today.slice(0, 10)}`, provider: "resend", messages: 2, recipients: 4 },
		{ period: `m:${today.slice(0, 7)}`, provider: "resend", messages: 2, recipients: 4 },
	]);
	const view = await usage.readOutboundUsage(f.env);
	assert.equal(view.providers[0].day.messages, 2);
});

test("thresholds alert once per provider, scope and period; webhooks go to admins", async (t) => {
	const resend = await fakeResend(t, () => "accept");
	const f = await createFixture(t, { resendUrl: resend.url });
	f.raw.prepare("INSERT INTO outbound_quota (provider, daily_limit, monthly_limit, source, observed_at) VALUES ('resend', 5, 1000, 'api', ?)").run(seconds());
	for (let index = 0; index < 3; index += 1) await send.sendEmail(f.env, f.input());
	assert.equal(f.quotaHooks().length, 0);
	await send.sendEmail(f.env, f.input());
	assert.deepEqual(f.quotaHooks().map((hook) => hook.threshold), [80]);
	await send.sendEmail(f.env, f.input());
	await send.sendEmail(f.env, f.input());
	assert.deepEqual(f.quotaHooks().map((hook) => [hook.scope, hook.threshold]), [["daily", 80], ["daily", 100]]);
	const view = await usage.readOutboundUsage(f.env);
	assert.equal(view.alerts.length, 2);
	assert.equal(await usage.acknowledgeOutboundAlert(f.env, view.alerts[0].id), true);
	assert.equal((await usage.readOutboundUsage(f.env)).alerts.length, 1);
	await send.sendEmail(f.env, f.input());
	assert.equal(f.quotaHooks().length, 2, "no storm: an acknowledged threshold is not raised again this period");
	assert.deepEqual(usage.alertThresholds({ OUTBOUND_QUOTA_ALERTS: "50, 90,90" }), [50, 90]);
	assert.deepEqual(usage.alertThresholds({ OUTBOUND_QUOTA_ALERTS: "off" }), []);
});

test("Resend's quota headers and usage endpoint, and SES's account quota, are reconciled into the readings", async (t) => {
	const resend = await fakeResend(t, () => ({ accept: true, headers: { "x-resend-daily-quota": "95", "x-resend-monthly-quota": "2900" } }));
	resend.state.usage = { emails: { daily: { used: 95, limit: 100 }, monthly: { used: 2900, limit: 3000 } } };
	const f = await createFixture(t, { resendUrl: resend.url });
	await usage.reconcileQuotas(f.env, ["resend"]);
	const quota = f.raw.prepare("SELECT * FROM outbound_quota WHERE provider = 'resend'").get();
	assert.deepEqual([quota.daily_limit, quota.monthly_limit, quota.source], [100, 3000, "api"]);
	await send.sendEmail(f.env, f.input());
	assert.equal(f.raw.prepare("SELECT daily_used FROM outbound_quota WHERE provider = 'resend'").get().daily_used, 95);
	assert.deepEqual(f.quotaHooks().map((hook) => [hook.scope, hook.threshold]).sort(), [["daily", 80], ["monthly", 80]]);

	const realFetch = globalThis.fetch;
	globalThis.fetch = async (url, init) => String(url).endsWith("/v2/email/account")
		? new Response(JSON.stringify({ SendQuota: { Max24HourSend: 200, SentLast24Hours: 199.0, MaxSendRate: 1 } }), { status: 200 })
		: realFetch(url, init);
	t.after(() => { globalThis.fetch = realFetch; });
	const g = await createFixture(t, { provider: "ses" });
	await usage.runQuotaReconcile(g.env);
	const ses = g.raw.prepare("SELECT * FROM outbound_quota WHERE provider = 'ses'").get();
	assert.deepEqual([ses.daily_limit, ses.daily_used], [200, 199]);
	assert.deepEqual(g.quotaHooks().map((hook) => hook.threshold), [80]);
});

test("a quota refusal raises the 100 % alert at once, once, and tenant B sees none of it", async (t) => {
	const resend = await fakeResend(t, () => ({ status: 429, name: "daily_quota_exceeded", message: "You have exceeded your daily email sending quota." }));
	const a = await createFixture(t, { resendUrl: resend.url });
	const b = await createFixture(t, { resendUrl: resend.url });
	await send.sendEmail(a.env, a.input());
	await send.sendEmail(a.env, a.input());
	assert.equal(a.quotaHooks().length, 1);
	assert.equal(a.quotaHooks()[0].threshold, 100);
	assert.match(a.quotaHooks()[0].reason, /daily email sending quota/);
	assert.ok(a.raw.prepare("SELECT exhausted_until FROM outbound_quota").get().exhausted_until > seconds());
	assert.equal(b.raw.prepare("SELECT count(*) AS n FROM outbound_alerts").get().n, 0);
});

// ---- secondary provider and circuit breaker ----

/**
 * Answers every request that is not to the loopback fake Resend: SES (scripted per send), and nothing else leaves the
 * process (Cloudflare DNS lookups get a 404).
 */
function fakeAws(t, { sends = [], identity = null } = {}) {
	const realFetch = globalThis.fetch;
	const state = { sends: [], other: [] };
	const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	globalThis.fetch = async (url, init = {}) => {
		const target = String(url);
		if (target.startsWith("http://127.0.0.1")) return realFetch(url, init);
		if (target.endsWith("/v2/email/outbound-emails")) {
			state.sends.push(JSON.parse(init.body));
			const action = sends.shift() ?? "accept";
			if (action === "accept") return json(200, { MessageId: `ses-${state.sends.length}` });
			return json(action.status, { __type: action.code, message: action.message ?? action.code });
		}
		if (target.includes("/v2/email/identities/")) return identity ? json(200, identity) : json(404, { __type: "NotFoundException", message: "none" });
		state.other.push(target);
		return json(404, { message: "not here" });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	return state;
}

const withFallback = (f, provider = "ses") => f.raw.prepare("INSERT INTO domain_sending_fallback (domain_id, provider, verified_at, updated_at) VALUES ('d1', ?, ?, ?)").run(provider, seconds(), seconds());

test("a quota refusal fails over to the verified secondary, keeps the primary out, then one probe brings it back", async (t) => {
	const resend = await fakeResend(t, [{ status: 429, name: "daily_quota_exceeded" }, "accept", "accept"]);
	const aws = fakeAws(t);
	const f = await createFixture(t, { resendUrl: resend.url });
	withFallback(f);

	const first = await send.sendEmail(f.env, f.input());
	assert.ok(!first.retrying && !first.unconfirmed);
	assert.equal(f.message(first.messageId).status, "sent");
	assert.equal(f.row().provider, "ses", "the carrier is recorded");
	assert.equal(aws.sends.length, 1);
	const breaker = f.raw.prepare("SELECT * FROM outbound_breaker WHERE provider = 'resend'").get();
	assert.ok(breaker.open_until * 1000 > Date.now(), "the primary is kept out");

	// While it is out, mail goes straight to the secondary.
	await send.sendEmail(f.env, f.input({ subject: "Second" }));
	assert.equal(resend.requests.length, 1);
	assert.equal(aws.sends.length, 2);

	// Cooling over: one message probes the primary and closes the breaker.
	f.raw.prepare("UPDATE outbound_breaker SET open_until = ? WHERE provider = 'resend'").run(seconds() - 1);
	const third = await send.sendEmail(f.env, f.input({ subject: "Third" }));
	assert.equal(resend.delivered.length, 1);
	assert.equal(f.raw.prepare("SELECT provider FROM outbound_delivery WHERE message_id = ?").get(third.messageId).provider, "resend");
	assert.equal(f.raw.prepare("SELECT open_until FROM outbound_breaker WHERE provider = 'resend'").get().open_until, null);
	await send.sendEmail(f.env, f.input({ subject: "Fourth" }));
	assert.equal(resend.delivered.length, 2);
	assert.equal(aws.sends.length, 2);
	assert.deepEqual(aws.other.filter((url) => !url.includes("gravatar.com")), []);
});

test("no failover after an ambiguous attempt: the job stays on the provider that may hold it", async (t) => {
	const resend = await fakeResend(t, ["accept-then-reset", "accept"]);
	const aws = fakeAws(t);
	const f = await createFixture(t, { resendUrl: resend.url });
	withFallback(f);
	const first = await send.sendEmail(f.env, f.input());
	assert.equal(first.retrying, true);
	assert.equal(aws.sends.length, 0, "an ambiguous outcome never moves to the secondary");
	// Even with the primary kept out meanwhile, the retry goes back to Resend under the same key.
	f.raw.prepare("INSERT INTO outbound_breaker (provider, failures, opens, open_until, updated_at) VALUES ('resend', 3, 1, ?, ?)").run(seconds() + 3600, seconds());
	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.message(first.messageId).status, "sent");
	assert.equal(aws.sends.length, 0);
	assert.equal(resend.delivered.length, 1, "Resend's idempotency kept it to one message");
	assert.equal(f.row().provider, "resend");
});

test("a secondary's permanent refusal does not fail a message the primary only deferred", async (t) => {
	const resend = await fakeResend(t, [{ status: 503, name: "internal_server_error" }, "accept"]);
	const aws = fakeAws(t, { sends: [{ status: 400, code: "MailFromDomainNotVerifiedException" }] });
	const f = await createFixture(t, { resendUrl: resend.url });
	withFallback(f);
	const first = await send.sendEmail(f.env, f.input());
	assert.equal(first.retrying, true);
	assert.equal(aws.sends.length, 1);
	assert.equal(f.job().status, "retrying");
	assert.deepEqual(f.failedHooks(), []);
	f.makeDue();
	await send.processOutboundQueue(f.env, f.wakeFor());
	assert.equal(f.message(first.messageId).status, "sent");
	assert.equal(f.row().provider, "resend");
});

test("a secondary provider is refused until it verifies the domain, and must differ from the primary", async (t) => {
	const f = await createFixture(t, { resendUrl: "http://127.0.0.1:1" });
	const domain = f.raw.prepare("SELECT * FROM domains WHERE id = 'd1'").get();
	const row = { id: domain.id, hostname: domain.hostname, zoneId: domain.zone_id, sendingProvider: domain.sending_provider, userId: domain.user_id };
	const pending = fakeAws(t, { identity: { VerifiedForSendingStatus: false, DkimAttributes: { Status: "PENDING", Tokens: ["abc"] } } });
	await assert.rejects(failover.setFallbackProvider(f.env, row, "ses"), (error) => error instanceof failover.FallbackError && /not verified/.test(error.message));
	await assert.rejects(failover.setFallbackProvider(f.env, row, "resend"), /differ from the primary/);
	const view = await failover.getFallbackView(f.env, row);
	assert.deepEqual(view.candidates.map((candidate) => [candidate.provider, candidate.verified, candidate.records[0]?.name]), [["ses", false, "abc._domainkey.example.com"]]);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM domain_sending_fallback").get().n, 0);
	assert.ok(pending.other.every((url) => url.includes("api.cloudflare.com") || url.includes("/v2/email/account")), "only DNS and account lookups besides SES identities");
});

test("a verified secondary is accepted and shown with its records", async (t) => {
	fakeAws(t, { identity: { VerifiedForSendingStatus: true, DkimAttributes: { Status: "SUCCESS", Tokens: ["abc"] } } });
	const f = await createFixture(t, { resendUrl: "http://127.0.0.1:1" });
	const domain = f.raw.prepare("SELECT * FROM domains WHERE id = 'd1'").get();
	const row = { id: domain.id, hostname: domain.hostname, zoneId: domain.zone_id, sendingProvider: domain.sending_provider, userId: domain.user_id };
	const view = await failover.setFallbackProvider(f.env, row, "ses");
	assert.equal(view.fallback.provider, "ses");
	assert.equal(view.candidates[0].verified, true);
	await failover.setFallbackProvider(f.env, row, null);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM domain_sending_fallback").get().n, 0);
});

// ---- SES tenant isolation ----

test("SES sends name the install's SES tenant and configuration set; a malformed tenant name sends nothing", async (t) => {
	const aws = fakeAws(t);
	const f = await createFixture(t, { provider: "ses" });
	Object.assign(f.env, { SES_TENANT_NAME: "acme_corp", SES_CONFIGURATION_SET: "acme-events" });
	const first = await send.sendEmail(f.env, f.input());
	assert.equal(f.message(first.messageId).status, "sent");
	assert.equal(aws.sends[0].TenantName, "acme_corp");
	assert.equal(aws.sends[0].ConfigurationSetName, "acme-events");

	const g = await createFixture(t, { provider: "ses" });
	await send.sendEmail(g.env, g.input());
	assert.equal(aws.sends.length, 2);
	assert.ok(!("TenantName" in aws.sends[1]) && !("ConfigurationSetName" in aws.sends[1]), "nothing is named without the settings");

	const h = await createFixture(t, { provider: "ses" });
	h.env.SES_TENANT_NAME = "acme corp!";
	await assert.rejects(send.sendEmail(h.env, h.input()), /SES_TENANT_NAME/);
	assert.equal(aws.sends.length, 2, "no provider call");

	// The SES setting concerns SES only: a Resend domain still sends.
	const resend = await fakeResend(t);
	const k = await createFixture(t, { resendUrl: resend.url });
	k.env.SES_TENANT_NAME = "acme corp!";
	const other = await send.sendEmail(k.env, k.input());
	assert.equal(k.message(other.messageId).status, "sent");
});

test("domain setup creates the SES tenant once and associates the identity and configuration set with it", async (t) => {
	const realFetch = globalThis.fetch;
	const calls = [];
	globalThis.fetch = async (url, init = {}) => {
		const target = String(url);
		if (target.includes("sts.")) return new Response("<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account><Arn>arn:aws:iam::123456789012:user/x</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>", { status: 200 });
		calls.push({ path: new URL(target).pathname, body: JSON.parse(init.body) });
		if (target.endsWith("/v2/email/tenants")) return new Response(JSON.stringify({ __type: "AlreadyExistsException", message: "exists" }), { status: 400 });
		return new Response("{}", { status: 200 });
	};
	t.after(() => { globalThis.fetch = realFetch; });
	const config = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "secret", region: "eu-west-1" };
	assert.equal(await sesTenant.ensureSesTenant({}, config, "example.com"), false);
	assert.equal(calls.length, 0);
	assert.equal(await sesTenant.ensureSesTenant({ SES_TENANT_NAME: "acme", SES_CONFIGURATION_SET: "acme-events" }, config, "example.com"), true);
	assert.deepEqual(calls, [
		{ path: "/v2/email/tenants", body: { TenantName: "acme", SuppressionAttributes: { SuppressionScope: "TENANT" } } },
		{ path: "/v2/email/tenants/resources", body: { TenantName: "acme", ResourceArn: "arn:aws:ses:eu-west-1:123456789012:identity/example.com" } },
		{ path: "/v2/email/tenants/resources", body: { TenantName: "acme", ResourceArn: "arn:aws:ses:eu-west-1:123456789012:configuration-set/acme-events" } },
	]);
});

// ---- sending ceiling ----

test("the hourly ceiling refuses an account's next message before storing anything, and tells the admins once", async (t) => {
	const resend = await fakeResend(t);
	const f = await createFixture(t, { resendUrl: resend.url });
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "2" });
	await send.sendEmail(f.env, f.input());
	await send.sendEmail(f.env, f.input({ subject: "Two" }));
	const stored = () => f.raw.prepare("SELECT COUNT(*) AS n FROM messages").get().n;
	const before = stored();
	for (let i = 0; i < 2; i += 1) {
		await assert.rejects(send.sendEmail(f.env, f.input({ subject: "Three" })), (error) => {
			assert.ok(error instanceof ceiling.OutboundCeilingError);
			assert.equal(error.scope, "account");
			assert.equal(getSendErrorStatus(error.message), 429, "the web and API routes answer 429");
			assert.ok(error.retryAfterMs > 55 * 60_000);
			return true;
		});
	}
	assert.equal(stored(), before, "nothing stored");
	assert.equal(resend.delivered.length, 2);
	const alerts = f.raw.prepare("SELECT * FROM outbound_alerts WHERE provider = 'ceiling'").all();
	assert.equal(alerts.length, 1);
	assert.equal(alerts[0].scope, "account");
	assert.equal(JSON.parse(alerts[0].detail).reason, "kevin@example.com");
	assert.equal(f.quotaHooks().filter((hook) => hook.provider === "ceiling").length, 1);

	// An hour later the account may send again.
	f.raw.prepare("UPDATE outbound_sends SET created_at = created_at - 3601").run();
	await send.sendEmail(f.env, f.input({ subject: "Later" }));
	assert.equal(resend.delivered.length, 3);
});

test("the ceiling counts recipients per account, and messages across the tenant", async (t) => {
	const resend = await fakeResend(t);
	const f = await createFixture(t, { resendUrl: resend.url });
	Object.assign(f.env, { OUTBOUND_MAX_RECIPIENTS_PER_HOUR: "3" });
	await send.sendEmail(f.env, f.input({ to: "a@example.org, b@example.org" }));
	await assert.rejects(send.sendEmail(f.env, f.input({ to: "c@example.org", cc: "d@example.org" })), /3 recipients per hour/);
	await send.sendEmail(f.env, f.input({ to: "c@example.org" }));

	const g = await createFixture(t, { resendUrl: resend.url });
	Object.assign(g.env, { OUTBOUND_TENANT_MAX_PER_HOUR: "2", OUTBOUND_MAX_PER_HOUR: "0" });
	g.raw.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'lena@example.com', 'Lena', 'x', ?)").run(seconds());
	g.raw.prepare("INSERT INTO outbound_sends (id, user_id, recipients, created_at) VALUES ('other', 'u2', 1, ?)").run(seconds());
	await send.sendEmail(g.env, g.input());
	await assert.rejects(send.sendEmail(g.env, g.input()), (error) => error instanceof ceiling.OutboundCeilingError && error.scope === "tenant");
	assert.equal(g.raw.prepare("SELECT COUNT(*) AS n FROM outbound_alerts WHERE provider = 'ceiling' AND scope = 'tenant'").get().n, 1);

	// "0" everywhere: no ceiling.
	assert.deepEqual(ceiling.ceilingLimits({ OUTBOUND_MAX_PER_HOUR: "0", OUTBOUND_MAX_RECIPIENTS_PER_HOUR: "0", OUTBOUND_TENANT_MAX_PER_HOUR: "0" }), { messages: 0, recipients: 0, tenantMessages: 0 });
	assert.deepEqual(ceiling.ceilingLimits({}), { messages: 200, recipients: 1000, tenantMessages: 2000 });
});
