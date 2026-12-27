import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// rc2 P5 (docs/relatorios/seguranca-fork-mailflare.md, A5 and M10): in tenancy mode a tenant's app never reserves a
// mail domain on its own (the operator does, with the CLI), a public suffix is never reserved, and a domain the
// registry does not give to the tenant (restored from a backup, left in its database) is disabled and cannot send.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-rc2-tenancy-domain-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	bundle: true, platform: "node", format: "esm", target: "node22", tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	stdin: {
		contents: `
			export { installTenancy, uninstallTenancy, runWithTenant } from "./server/tenancy/context.ts";
			export { claimMailDomain } from "./src/lib/tenancy/index.ts";
			export { TenantRegistry, RegistryError } from "./server/tenancy/registry.ts";
			export { TenantManager } from "./server/tenancy/manager.ts";
			export { domainHooks } from "./server/tenancy/index.ts";
			export { runCli } from "./server/tenancy/cli.ts";
			export { addDomainForUser } from "./src/lib/domains/service.ts";
			export { getOutboundProviderConfig } from "./src/lib/email/outbound-provider.ts";
			export { exportDatabaseRecords } from "./src/lib/backups/export.ts";
			export { restoreUploadedBackup } from "./src/lib/backups/recovery.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-tenancy-domain-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
});
const m = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const KEY = "k".repeat(40);
const dirs = [];
after(() => { for (const dir of dirs) try { rmSync(dir, { recursive: true, force: true }); } catch { /* locked on Windows */ } });
function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "mailflare-rc2-tenancy-"));
	dirs.push(dir);
	return dir;
}

function cli(dir, ...argv) {
	const out = [];
	const err = [];
	const code = m.runCli(argv, { out: (line) => out.push(line), err: (line) => err.push(line), env: { DATA_DIR: dir, MAILFLARE_TENANCY_KEY: KEY } });
	return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A migrated tenant database with an admin, and the env and scope the app code runs with. */
async function tenantApp(t, id, registry) {
	const database = new m.SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await m.applyMigrations(database, join(root, "drizzle", "migrations"));
	database.db.exec("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'admin@own.test', 'x', 'Admin', 'admin', 0)");
	const env = { DB: database, BUCKET: memoryBucket(), MAILFLARE_RUNTIME: "node" };
	const scope = { id, env, signingSecret: registry.signingSecret(id) };
	return { database, env, scope, run: (fn) => m.runWithTenant(scope, fn) };
}

function world(t) {
	const dir = tempDir();
	const registry = new m.TenantRegistry(dir, KEY);
	t.after(() => registry.close());
	registry.create("acme");
	registry.create("globex");
	m.installTenancy(...m.domainHooks(registry));
	t.after(() => m.uninstallTenancy());
	t.mock.method(globalThis, "fetch", async (url) => { throw new Error(`unexpected fetch ${url}`); });
	return { dir, registry };
}

// ---- A5 ----

test("tenant A does not reserve a domain without proof (no TXT): the app adds only what the registry already gives it, skipDns or not", async (t) => {
	const { registry } = world(t);
	const acme = await tenantApp(t, "acme", registry);
	for (const skipDns of [true, false]) {
		await assert.rejects(acme.run(() => m.addDomainForUser(acme.env, "u1", `free-${skipDns}.test`, { skipDns })), `skipDns ${skipDns}`);
		assert.equal(registry.snapshot().domains.has(`free-${skipDns}.test`), false, `no reservation made (skipDns ${skipDns})`);
	}
	assert.throws(() => acme.run(() => m.claimMailDomain("direct.test")));
	assert.equal(registry.snapshot().domains.has("direct.test"), false);
	assert.equal(acme.database.db.prepare("SELECT count(*) AS n FROM domains").get().n, 0, "no domain row left behind");
});

test("the operator reserves with the CLI, and then the tenant's app can add that domain", async (t) => {
	const { dir, registry } = world(t);
	assert.equal(cli(dir, "domain", "add", "acme", "acme-mail.test").code, 0);
	const acme = await tenantApp(t, "acme", registry);
	const { domain } = await acme.run(() => m.addDomainForUser(acme.env, "u1", "acme-mail.test", { skipDns: true }));
	assert.equal(domain.hostname, "acme-mail.test");
	assert.equal(registry.snapshot().domains.get("acme-mail.test"), "acme");
});

test("a refusal says the same thing whether the domain is another tenant's, related to one, or free (no oracle of other tenants' domains)", async (t) => {
	const { registry } = world(t);
	registry.claimDomain("globex", "globex.test");
	registry.addHost("globex", "webmail.globex-corp.test");
	const acme = await tenantApp(t, "acme", registry);
	const messages = [];
	for (const hostname of ["globex.test", "sub.globex.test", "globex-corp.test", "nobody-has-this.test"]) {
		const error = await acme.run(() => m.addDomainForUser(acme.env, "u1", hostname, { skipDns: true })).then(() => null, (caught) => caught);
		assert.ok(error, `${hostname} was accepted`);
		assert.ok(!error.message.includes("globex"), `${hostname}: ${error.message}`);
		messages.push(error.message);
	}
	assert.equal(new Set(messages).size, 1, JSON.stringify(messages));
});

// ---- M10 ----

test("com.br is refused (public suffix, embedded list, no network), for the operator too, even with --force", (t) => {
	const dir = tempDir();
	const registry = new m.TenantRegistry(dir, KEY);
	t.after(() => registry.close());
	registry.create("acme");
	for (const suffix of ["com.br", "COM.BR.", "co.uk", "gov.br", "github.io"]) {
		assert.throws(() => registry.claimDomain("acme", suffix), m.RegistryError, suffix);
		assert.throws(() => registry.claimDomain("acme", suffix, { force: true }), m.RegistryError, `${suffix} forced`);
	}
	assert.throws(() => registry.addHost("acme", "com.br"), m.RegistryError, "a public suffix is no web host either");
	assert.equal(registry.snapshot().domains.size, 0);
	const refused = cli(dir, "domain", "add", "acme", "com.br", "--force");
	assert.equal(refused.code, 1);
	assert.match(refused.err, /public suffix/i);
	// A registrable name under a public suffix is fine.
	assert.equal(registry.claimDomain("acme", "acme.com.br"), "acme.com.br");
	assert.equal(registry.claimDomain("acme", "acme.github.io"), "acme.github.io");
});

test("restore with another tenant's domain: the domain is disabled and does not send, and is not reserved for the restoring tenant", async (t) => {
	const { registry } = world(t);
	registry.claimDomain("acme", "own.test");
	registry.claimDomain("globex", "globex.test");
	const acme = await tenantApp(t, "acme", registry);
	// A backup that lists acme's own domain, globex's domain and a domain nobody reserved.
	const source = new m.SqliteDatabase(":memory:");
	t.after(() => source.db.close());
	await m.applyMigrations(source, join(root, "drizzle", "migrations"));
	source.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'admin@own.test', 'x', 'Admin', 'admin', 0);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
			('d1', 'u1', 'own.test', 'manual', 'active', 'cloudflare', 0),
			('d2', 'u1', 'globex.test', 'manual', 'active', 'cloudflare', 0),
			('d3', 'u1', 'unreserved.test', 'manual', 'active', 'cloudflare', 0);
	`);
	const content = await m.exportDatabaseRecords(source);
	await acme.run(() => m.restoreUploadedBackup(acme.env, content.buffer.slice(content.byteOffset, content.byteOffset + content.byteLength)));
	const status = Object.fromEntries(acme.database.db.prepare("SELECT hostname, status FROM domains").all().map((row) => [row.hostname, row.status]));
	assert.equal(status["own.test"], "active");
	assert.notEqual(status["globex.test"], "active", "another tenant's domain stays active after the restore");
	assert.notEqual(status["unreserved.test"], "active", "an unreserved domain stays active after the restore");
	// The sending path checks the reservation, whatever the row says.
	acme.env.EMAIL = { send: async () => ({ messageId: "x" }) };
	assert.equal((await acme.run(() => m.getOutboundProviderConfig(acme.env, "admin@own.test"))).provider, "cloudflare");
	const refused = /the domain is not assigned to this install/;
	for (const from of ["admin@globex.test", "Admin <x@unreserved.test>"]) await assert.rejects(acme.run(() => m.getOutboundProviderConfig(acme.env, from)), refused, from);
	acme.database.db.exec("UPDATE domains SET status = 'active'");
	await assert.rejects(acme.run(() => m.getOutboundProviderConfig(acme.env, "admin@globex.test")), refused, "re-enabled in the database: still refused");
	assert.equal(registry.snapshot().domains.get("globex.test"), "globex");
	assert.equal(registry.snapshot().domains.has("unreserved.test"), false);
});

test("opening a tenant's runtime does not reserve the domains its database lists, and disables the ones the registry does not give it", async (t) => {
	const { registry } = world(t);
	registry.claimDomain("acme", "own.test");
	registry.claimDomain("globex", "globex.test");
	// The tenant's database on disk, as a restore or an older version left it.
	const tenantDir = registry.tenantDir("acme");
	mkdirSync(tenantDir, { recursive: true });
	const database = new m.SqliteDatabase(join(tenantDir, "mailflare.sqlite"));
	await m.applyMigrations(database, join(root, "drizzle", "migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'admin@own.test', 'x', 'Admin', 'admin', 0);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES
			('d1', 'u1', 'own.test', 'manual', 'active', 0), ('d2', 'u1', 'globex.test', 'manual', 'active', 0), ('d3', 'u1', 'unreserved.test', 'manual', 'active', 0);
	`);
	database.db.close();
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: join(root, "drizzle", "migrations"), start: () => () => {}, refreshMs: 60_000 });
	t.after(() => manager.stop());
	const opened = await manager.open("acme");
	assert.equal(registry.snapshot().domains.has("unreserved.test"), false, "the runtime reserved a domain nobody gave it");
	assert.equal(registry.snapshot().domains.get("globex.test"), "globex");
	const rows = Object.fromEntries(opened.runtime.database.db.prepare("SELECT hostname, status FROM domains").all().map((row) => [row.hostname, row.status]));
	assert.equal(rows["own.test"], "active");
	assert.notEqual(rows["globex.test"], "active");
	assert.notEqual(rows["unreserved.test"], "active");
});
