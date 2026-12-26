import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

const { app, newDatabase } = await loadApp("robustness-core", `
	export { issueRecoveryCodes, consumeRecoveryCode } from "./src/lib/auth/recovery-codes.ts";
	export { confirmMfaEnrollment } from "./src/lib/auth/mfa.ts";
	export { deadLetterInboundMail } from "./src/lib/email/dead-letter.ts";
	export { getSuppressionMode } from "./src/lib/deliverability/suppression.ts";
	export { exportDatabaseRecords, restoreDatabaseRecords } from "./src/lib/backups/export.ts";
	export { dispatchWebhooks, processWebhookRetry, runDelivery } from "./src/lib/email/webhooks.ts";
`, {
	mocks: {
		"@/lib/dns-query": `export async function queryDns(name, type) { return type === "A" ? ["93.184.216.34"] : []; }`,
		"@/lib/auth/totp": `export const buildOtpauthUrl = () => ""; export const generateTotpSecret = () => "secret"; export const matchTotpStep = async () => 7;`,
	},
});

const USER = "INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('u', 'u@one.test', 'hash', 'U', 'admin', 1, 1);";
const refuseNewCodes = (sqlite) => sqlite.exec("CREATE TRIGGER refuse_codes BEFORE INSERT ON mfa_recovery_codes BEGIN SELECT RAISE(ABORT, 'disk full'); END;");

test("a failure while replacing the recovery codes leaves the old ones working", async (t) => {
	const { env, sqlite } = await newDatabase(t, USER);
	const [old] = await app.issueRecoveryCodes(env, "u");
	refuseNewCodes(sqlite);
	await assert.rejects(app.issueRecoveryCodes(env, "u"));
	assert.equal(await app.consumeRecoveryCode(env, "u", old), true);
});

test("two-factor is not turned on when its recovery codes cannot be stored", async (t) => {
	const { env, sqlite } = await newDatabase(t, USER);
	refuseNewCodes(sqlite);
	await assert.rejects(app.confirmMfaEnrollment(env, { id: "u", totpSecret: "secret", totpEnabled: false }, "000000"));
	assert.equal(sqlite.prepare("SELECT totp_enabled AS enabled FROM users").get().enabled, 0);
	sqlite.exec("DROP TRIGGER refuse_codes");
	const confirmed = await app.confirmMfaEnrollment(env, { id: "u", totpSecret: "secret", totpEnabled: false }, "000000");
	assert.equal(confirmed.recoveryCodes.length, 8);
	assert.equal(sqlite.prepare("SELECT totp_enabled AS enabled FROM users").get().enabled, 1);
});

test("suppression reads off before its migration, and reports any other database error", async (t) => {
	const { env, sqlite } = await newDatabase(t);
	sqlite.exec("ALTER TABLE app_settings DROP COLUMN suppression_mode");
	assert.equal(await app.getSuppressionMode(env), "off");
	const broken = { DB: { prepare() { throw new Error("database is locked"); } } };
	await assert.rejects(app.getSuppressionMode(broken));
});

const SIGN_IN = `
	INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s', 'u', 'session-hash', 9999999999, 1);
	INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('p', 'u', 'reset-hash', 9999999999, 1);
	INSERT INTO login_challenges (id, user_id, token_hash, expires_at, created_at) VALUES ('l', 'u', 'login-hash', 9999999999, 1);`;
const STATE_TABLES = ["sessions", "password_reset_tokens", "login_challenges"];

test("a backup carries no sign-in state, and restoring one that does brings none back", async (t) => {
	const { env, sqlite } = await newDatabase(t, USER + SIGN_IN);
	await app.issueRecoveryCodes(env, "u");
	const document = JSON.parse(new TextDecoder().decode(await new Response(await app.exportDatabaseRecords(env.DB)).arrayBuffer()));
	for (const table of STATE_TABLES) {
		assert.deepEqual(document.tables[table], [], `${table} is not exported`);
		assert.ok(document.includedTables.includes(table), `${table} stays listed, so older versions accept the file`);
	}
	// The shape an older version wrote: the same document with the rows in it.
	for (const table of STATE_TABLES) document.tables[table] = sqlite.prepare(`SELECT * FROM ${table}`).all();
	await app.restoreDatabaseRecords(env.DB, new TextEncoder().encode(JSON.stringify(document)).buffer, { bucket: memoryBucket() });
	for (const table of STATE_TABLES) assert.equal(sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0, `${table} is not restored`);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM users").get().n, 1);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM mfa_recovery_codes").get().n, 8, "recovery codes are");
});

async function webhookFixture(t) {
	const { env, sqlite } = await newDatabase(t, `${USER}
		INSERT INTO webhooks (id, user_id, url, secret, events, enabled, max_attempts, created_at)
			VALUES ('hook', 'u', 'https://hooks.example.com/in', 'secret', '["message.inbound"]', 1, 5, 1);`);
	const queued = [];
	const posted = [];
	const endpoint = { status: 200 };
	t.mock.method(globalThis, "fetch", async (url) => { posted.push(String(url)); return new Response("x", { status: endpoint.status }); });
	t.mock.method(console, "error", () => undefined);
	env.OUTBOUND_QUEUE = { send: async (message) => { queued.push(message); } };
	const delivery = () => sqlite.prepare("SELECT id, status, attempts FROM webhook_deliveries").get();
	return { env, queued, posted, endpoint, delivery };
}

test("the first webhook attempt runs from the queue, once, however often the message is delivered", async (t) => {
	const { env, queued, posted, delivery } = await webhookFixture(t);
	await app.dispatchWebhooks(env, "u", "message.inbound", { messageId: "m" });
	assert.deepEqual(posted, [], "the mail does not wait for the endpoint");
	assert.equal(queued.length, 1);
	await app.processWebhookRetry(env, queued[0]);
	await app.processWebhookRetry(env, queued[0]);
	await app.processWebhookRetry(env, { kind: "webhook.retry", deliveryId: queued[0].deliveryId });
	assert.equal(posted.length, 1);
	assert.equal(delivery().status, "delivered");
	await app.runDelivery(env, delivery().id, { userId: "u" });
	assert.equal(posted.length, 2, "the retry button still posts");
});

test("a retry queued before a manual one is dropped, and the newest one runs", async (t) => {
	const { env, queued, posted, endpoint, delivery } = await webhookFixture(t);
	endpoint.status = 500;
	await app.dispatchWebhooks(env, "u", "message.inbound", { messageId: "m" });
	await app.processWebhookRetry(env, queued[0]);
	await app.runDelivery(env, delivery().id, { userId: "u" });
	assert.equal(queued.length, 3);
	await app.processWebhookRetry(env, queued[1]);
	assert.equal(posted.length, 2, "the older retry does not post");
	await app.processWebhookRetry(env, queued[2]);
	assert.equal(posted.length, 3);
});

test("without the queue the webhook is posted at once", async (t) => {
	const { env, posted, delivery } = await webhookFixture(t);
	env.OUTBOUND_QUEUE = { send: async () => { throw new Error("queue closed"); } };
	await app.dispatchWebhooks(env, "u", "message.inbound", { messageId: "m" });
	assert.equal(posted.length, 1);
	assert.equal(delivery().status, "delivered");
});

test("mail set aside keeps its bytes under dead/", async () => {
	const bucket = memoryBucket();
	await bucket.put("inbound/2026/a.eml", new TextEncoder().encode("Subject: Oi\r\n\r\nTexto"));
	const key = await app.deadLetterInboundMail({ BUCKET: bucket }, { rawR2Key: "inbound/2026/a.eml", from: "a@x.test", to: "b@y.test" }, new Error("database is locked"));
	assert.match(key, /^dead\//);
	assert.equal(new TextDecoder().decode(await (await bucket.get(key)).arrayBuffer()), "Subject: Oi\r\n\r\nTexto");
});
