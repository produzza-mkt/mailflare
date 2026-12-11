import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";
import { connectPlainClient } from "./helpers/imap-client.mjs";
import { makeHelpers, seedWorld } from "./helpers/imap-world.mjs";

// Multi-tenancy for the mail listeners: one IMAP, one submission and one inbound SMTP listener for every tenant.
// A login is routed by its address's domain (an unknown domain or a suspended tenant fails like a wrong password);
// an inbound recipient by its domain, each recipient in its own tenant.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-tenancy-mail-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { ImapServer } from "./server/imap/server.ts";
			export { Notifier } from "./server/imap/notifier.ts";
			export { SubmissionServer } from "./server/submission.ts";
			export { startSmtpListener } from "./server/runtime/smtp.ts";
			export { noTenantEnv } from "./server/tenancy/mail-scope.ts";
			export { installTenancy, uninstallTenancy, runWithTenant, currentScope } from "./server/tenancy/context.ts";
			export { generateAppPassword } from "./src/lib/api-keys.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { openRateLimiter } from "./server/runtime/misc.ts";
		`,
		resolveDir: root,
		sourcefile: "tenancy-mail-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	plugins: [{
		name: "mocks",
		setup(builder) {
			// SPF/DKIM lookups would hit the network; the verdicts do not matter here.
			builder.onResolve({ filter: /^\.\/smtp-auth$/ }, () => ({ path: "smtp-auth", namespace: "mock" }));
			builder.onLoad({ filter: /^smtp-auth$/, namespace: "mock" }, () => ({ loader: "js", contents: "export async function verifySmtpAuthentication() { return undefined; }" }));
		},
	}],
});
const m = await import(pathToFileURL(join(directory, "entry.mjs")).href);

/** Tenant "a" keeps the seeded domains (example.test, other.test); tenant "b" gets b-example.test and b-other.test. */
async function tenantWorld(t, id) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle/migrations"));
	seedWorld(database.db);
	if (id === "b") {
		database.db.exec(`
			UPDATE domains SET hostname = 'b-' || hostname;
			UPDATE users SET email = REPLACE(email, '@', '@b-');
		`);
	}
	const helpers = makeHelpers(database.db, m.generateAppPassword);
	const queued = [];
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		DEVICE_LOGIN_RATE_LIMIT: m.openRateLimiter(10, 60),
		BUCKET: { put: async () => {}, head: async () => null, get: async () => null },
		INBOUND_QUEUE: { send: async (payload) => { queued.push(`${payload.to}@tenant:${m.currentScope()?.id}`); } },
	};
	const state = { active: true };
	const notifier = new m.Notifier(env, 100);
	const scope = {
		key: id,
		env,
		mailer: { sendRaw: async () => true },
		notifier,
		active: () => state.active,
		run: (fn) => m.runWithTenant({ id, env }, fn),
	};
	return { id, database, env, scope, state, queued, ...helpers };
}

function setup(t) {
	m.installTenancy(() => {});
	t.after(() => m.uninstallTenancy());
}

function resolverFor(worlds) {
	return async (address) => {
		const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
		const world = worlds.find((w) => (w.id === "b" ? ["b-example.test", "b-other.test"] : ["example.test", "other.test"]).includes(domain));
		return world && world.state.active ? world.scope : null;
	};
}

test("IMAP: one listener, logins routed by the address's domain, each session confined to its tenant", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	a.addMessage({ id: "a1" });
	a.addMessage({ id: "a2" });
	b.addMessage({ id: "b1" });
	const keyA = await a.addKey({ id: "ka" });
	const keyB = await b.addKey({ id: "kb" });
	const server = new m.ImapServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, pollMs: 100, tenantFor: resolverFor([a, b]), timeouts: { revalidateMs: 50 } });
	const ports = await server.start();
	t.after(() => server.stop());
	t.mock.method(console, "warn", () => {});
	const open = async () => {
		const client = await connectPlainClient(ports.starttlsPort);
		t.after(() => client.end());
		await client.greeting();
		return client;
	};

	const clientA = await open();
	assert.equal((await clientA.login("me@example.test", keyA.fullKey)).status, "OK");
	assert.match((await clientA.cmd("SELECT INBOX")).text, /\* 2 EXISTS/);
	const clientB = await open();
	assert.equal((await clientB.login("me@b-example.test", keyB.fullKey)).status, "OK");
	assert.match((await clientB.cmd("SELECT INBOX")).text, /\* 1 EXISTS/);

	// Another tenant's key, an unknown domain and a key used on the wrong tenant all get the same answer.
	const refusals = [];
	for (const [user, secret] of [["me@b-example.test", keyA.fullKey], ["me@example.test", keyB.fullKey], ["me@unknown.test", keyA.fullKey]]) {
		const client = await open();
		const result = await client.login(user, secret);
		refusals.push(`${result.status} ${result.detail}`);
	}
	assert.deepEqual(refusals, Array(3).fill("NO [AUTHENTICATIONFAILED] Authentication failed"));

	// Suspending a tenant refuses new logins and ends its open sessions at the next credential check.
	b.state.active = false;
	const late = await open();
	assert.equal((await late.login("me@b-example.test", keyB.fullKey)).detail, "[AUTHENTICATIONFAILED] Authentication failed");
	await clientB.expect("BYE");
	assert.equal((await clientA.cmd("NOOP")).status, "OK", "the other tenant is untouched");
});

test("submission: AUTH is routed by the login's domain; unknown domains and other tenants' keys fail alike", async (t) => {
	setup(t);
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	const keyA = await a.addKey({ id: "ka", scopes: ["submission"] });
	const keyB = await b.addKey({ id: "kb", scopes: ["submission"] });
	const server = new m.SubmissionServer({ env: m.noTenantEnv(), hostname: "mail.test", tlsPort: null, starttlsPort: 0, host: "127.0.0.1", certificate: null, allowPlaintext: true, failureDelayMs: 0, tenantFor: resolverFor([a, b]) });
	const ports = await server.start();
	t.after(() => server.stop());
	t.mock.method(console, "warn", () => {});
	const verify = (user, pass) => nodemailer.createTransport({ host: "127.0.0.1", port: ports.starttlsPort, secure: false, ignoreTLS: true, auth: { user, pass } }).verify();
	assert.equal(await verify("me@example.test", keyA.fullKey), true);
	assert.equal(await verify("me@b-example.test", keyB.fullKey), true);
	await assert.rejects(verify("me@b-example.test", keyA.fullKey), /535/);
	await assert.rejects(verify("me@unknown.test", keyA.fullKey), /535/);
	b.state.active = false;
	await assert.rejects(verify("me@b-example.test", keyB.fullKey), /535/, "a suspended tenant's logins are refused");
});

test("inbound SMTP: each recipient goes to its own tenant; unknown domains are refused, suspended tenants deferred", async (t) => {
	setup(t);
	t.mock.method(console, "log", () => {});
	const a = await tenantWorld(t, "a");
	const b = await tenantWorld(t, "b");
	const resolver = resolverFor([a, b]);
	const tenantFor = async (address) => {
		const domain = address.slice(address.lastIndexOf("@") + 1).toLowerCase();
		if (domain === "c-suspended.test") return "unavailable";
		return (await resolver(address)) ?? "unknown";
	};
	const server = m.startSmtpListener(m.noTenantEnv(), null, { port: 0, host: "127.0.0.1", maxSize: 1e6, hostname: "mx.test", tls: null, tenantFor });
	t.after(() => server.close());
	if (!server.server.listening) await once(server.server, "listening");
	const transport = nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true });
	const info = await transport.sendMail({ from: "x@ext.test", to: ["me@example.test", "me@b-example.test", "me@nowhere.test", "me@c-suspended.test"], subject: "hi", text: "body" });
	assert.deepEqual(info.accepted.sort(), ["me@b-example.test", "me@example.test"]);
	assert.deepEqual(info.rejected.sort(), ["me@c-suspended.test", "me@nowhere.test"]);
	const codes = Object.fromEntries(info.rejectedErrors.map((error) => [error.recipient, error.responseCode]));
	assert.deepEqual(codes, { "me@nowhere.test": 550, "me@c-suspended.test": 451 });
	assert.deepEqual(a.queued, ["me@example.test@tenant:a"]);
	assert.deepEqual(b.queued, ["me@b-example.test@tenant:b"]);
});
