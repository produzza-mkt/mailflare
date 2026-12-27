import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";
import { connectSmtpPlain } from "./helpers/smtp-client.mjs";

// Multi-tenancy for inbound SMTP: one listener for every tenant, each recipient routed by its domain. IMAP and
// submission have the same test in their plugin (packages/plugin-app-imap/tests/tenancy-mail.test.mjs).

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-tenancy-mail-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { startSmtpListener } from "./server/runtime/smtp.ts";
			export { noTenantEnv } from "./server/tenancy/mail-scope.ts";
			export { installTenancy, uninstallTenancy, runWithTenant, currentScope } from "./server/tenancy/context.ts";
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
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'me@example.test', 'x', 'One', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.test', 'z', 1), ('d2', 'u1', 'other.test', 'z2', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('m1', 'u1', 'd1', 'me', 'personal', 1), ('m2', 'u1', 'd1', 'other', 'personal', 1);
	`);
	if (id === "b") {
		database.db.exec(`
			UPDATE domains SET hostname = 'b-' || hostname;
			UPDATE users SET email = REPLACE(email, '@', '@b-');
		`);
	}
	const queued = [];
	const env = {
		DB: database,
		MAILFLARE_RUNTIME: "node",
		DEVICE_LOGIN_RATE_LIMIT: m.openRateLimiter(10, 60),
		BUCKET: { put: async () => {}, head: async () => null, get: async () => null },
		INBOUND_QUEUE: { send: async (payload) => { queued.push(`${payload.to}@tenant:${m.currentScope()?.id}`); } },
	};
	const state = { active: true };
	const scope = {
		key: id,
		env,
		mailer: { sendRaw: async () => true },
		active: () => state.active,
		run: (fn) => m.runWithTenant({ id, env, signingSecret: `signing-secret-${id}` }, fn),
		onClose: () => () => {},
	};
	return { id, scope, state, queued };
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
	const info = await transport.sendMail({ from: "x@ext.test", to: ["me@nowhere.test", "me@c-suspended.test", "me@example.test", "me@b-example.test", "other@example.test"], subject: "hi", text: "body" });
	// One transaction, one tenant: the first accepted recipient's. The other tenant's recipient is deferred with
	// 452 4.5.3, so the sender delivers it in a transaction of its own (DATA has one reply for all recipients).
	assert.deepEqual(info.accepted.sort(), ["me@example.test", "other@example.test"]);
	const codes = Object.fromEntries(info.rejectedErrors.map((error) => [error.recipient, error.responseCode]));
	assert.deepEqual(codes, { "me@nowhere.test": 550, "me@c-suspended.test": 451, "me@b-example.test": 452 });
	assert.match(info.rejectedErrors.find((error) => error.recipient === "me@b-example.test").response, /^452 4\.5\.3 /);
	const retry = await transport.sendMail({ from: "x@ext.test", to: ["me@b-example.test"], subject: "hi", text: "body" });
	assert.deepEqual(retry.accepted, ["me@b-example.test"]);
	assert.deepEqual(a.queued.sort(), ["me@example.test@tenant:a", "other@example.test@tenant:a"]);
	assert.deepEqual(b.queued, ["me@b-example.test@tenant:b"]);
	// The pin is per transaction: the next transaction on the same connection may be another tenant's.
	const client = await connectSmtpPlain(server.server.address().port);
	t.after(() => client.end());
	await client.reply();
	await client.cmd("EHLO sender.test");
	await client.cmd("MAIL FROM:<x@ext.test>");
	assert.equal((await client.cmd("RCPT TO:<me@b-example.test>")).code, 250);
	assert.equal((await client.cmd("RCPT TO:<me@example.test>")).code, 452);
	await client.cmd("RSET");
	await client.cmd("MAIL FROM:<x@ext.test>");
	assert.equal((await client.cmd("RCPT TO:<me@example.test>")).code, 250);
});
