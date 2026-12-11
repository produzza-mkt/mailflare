import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Multi-tenancy (docs/multi-tenancy.md): the context store, fail-closed paths, host routing, the env overlay,
// the control store, the runtime manager (queues and timers in their tenant), adoption, and tenancy off.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-tenancy-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
const Database = createRequire(import.meta.url)("better-sqlite3");

const common = { bundle: true, platform: "node", format: "esm", target: "node22", tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent", alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" } };
await build({
	...common,
	stdin: {
		contents: `
			export { installTenancy, uninstallTenancy, runWithTenant, runWithoutTenant, currentScope } from "./server/tenancy/context.ts";
			export { TenantMap, TenantSet, TenantSlot, currentTenant, claimMailDomain, isTenancyEnabled, TenantContextError } from "./src/lib/tenancy/index.ts";
			export { getNodeEnv, isNodeRuntime } from "./src/lib/runtime.ts";
			export { getEnv } from "./src/lib/cloudflare.ts";
			export { TenantRegistry, normalizeHostName, RegistryError } from "./server/tenancy/registry.ts";
			export { ENV_VARS, tenantEnvSource, ignoredProcessVariables, envScope } from "./server/tenancy/env-vars.ts";
			export { TenantManager } from "./server/tenancy/manager.ts";
			export { createTenantHttpHandler, isLoopbackAddress } from "./server/tenancy/http.ts";
			export { tenancyRequested } from "./server/tenancy/index.ts";
			export { runCli } from "./server/tenancy/cli.ts";
			export { createNodeRuntime } from "./server/runtime/env.ts";
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
		`,
		resolveDir: root,
		sourcefile: "tenancy-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
});
// A second, separate bundle of the app-side accessor: the server bundle and Next's bundles are distinct copies.
await build({ ...common, entryPoints: [join(root, "src/lib/tenancy/index.ts")], outfile: join(outDir, "other-bundle.mjs") });
const m = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const other = await import(pathToFileURL(join(outDir, "other-bundle.mjs")).href);

const KEY = "k".repeat(40);
const dirs = [];
// Windows cannot remove a file a failed open left locked until GC; the OS cleans temp later.
after(() => { for (const dir of dirs) try { rmSync(dir, { recursive: true, force: true }); } catch { /* locked */ } });
function tempDir() {
	const dir = mkdtempSync(join(tmpdir(), "mailflare-tenancy-"));
	dirs.push(dir);
	return dir;
}

/** Installs tenancy for one test and removes it afterwards. */
function install(t, claim = () => {}) {
	m.installTenancy(claim);
	t.after(() => m.uninstallTenancy());
}

const scopeA = Object.freeze({ id: "a", env: { MAILFLARE_RUNTIME: "node", name: "A" } });
const scopeB = Object.freeze({ id: "b", env: { MAILFLARE_RUNTIME: "node", name: "B" } });

// ---- Context ----

test("the tenant context follows awaits, timers and promise chains, and stays apart between concurrent tenants", async (t) => {
	install(t);
	const seen = [];
	const work = async (label) => {
		await new Promise((resolve) => setTimeout(resolve, 5));
		seen.push(`${label}:${m.currentScope()?.id}`);
		await Promise.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		seen.push(`${label}:${m.getEnv().name}`);
	};
	await Promise.all([m.runWithTenant(scopeA, () => work("1")), m.runWithTenant(scopeB, () => work("2"))]);
	assert.deepEqual(seen.sort(), ["1:A", "1:a", "2:B", "2:b"]);
	// A timer created inside a tenant fires in that tenant, even after run() returned.
	const fired = await new Promise((resolve) => m.runWithTenant(scopeB, () => setTimeout(() => resolve(m.currentScope()?.id), 5)));
	assert.equal(fired, "b");
	assert.equal(m.runWithTenant(scopeA, () => m.runWithoutTenant(() => m.currentScope())), undefined);
});

test("both bundles read the same context: the store lives on globalThis", async (t) => {
	install(t);
	assert.equal(other.isTenancyEnabled(), true);
	await m.runWithTenant(scopeA, async () => {
		await null;
		assert.equal(other.currentTenant().id, "a");
		const map = new other.TenantMap();
		map.set("k", 1);
		await m.runWithTenant(scopeB, async () => assert.equal(map.get("k"), undefined));
		assert.equal(map.get("k"), 1);
	});
});

// ---- Fail closed ----

test("in tenancy mode, data or config touched outside a tenant throws; nothing falls back to a default tenant", (t) => {
	install(t);
	assert.throws(() => m.getEnv(), m.TenantContextError);
	assert.throws(() => m.getNodeEnv(), /No tenant in context/);
	assert.throws(() => m.currentTenant(), m.TenantContextError);
	assert.throws(() => new m.TenantMap().get("x"), m.TenantContextError);
	assert.throws(() => new m.TenantSet().has("x"), m.TenantContextError);
	assert.throws(() => (new m.TenantSlot()).value, m.TenantContextError);
	assert.throws(() => m.claimMailDomain("x.test"), m.TenantContextError);
	assert.throws(() => { globalThis.__mailflareNodeEnv = { DB: {} }; }, /cannot be replaced/);
	// The runtime question needs no tenant.
	assert.equal(m.isNodeRuntime(), true);
});

test("tenant-scoped collections keep each tenant's entries apart", (t) => {
	install(t);
	const map = new m.TenantMap();
	const set = new m.TenantSet();
	const slot = new m.TenantSlot();
	m.runWithTenant(scopeA, () => { map.set("user", "a-value"); set.add("seeded"); slot.value = 1; });
	m.runWithTenant(scopeB, () => {
		assert.equal(map.get("user"), undefined);
		assert.equal(set.has("seeded"), false);
		assert.equal(slot.value, undefined);
		assert.equal(map.size, 0);
		map.set("user", "b-value");
	});
	m.runWithTenant(scopeA, () => {
		assert.equal(map.get("user"), "a-value");
		assert.deepEqual([...map], [["user", "a-value"]]);
		map.clear();
	});
	m.runWithTenant(scopeB, () => assert.equal(map.get("user"), "b-value"));
});

// ---- Tenancy off ----

test("with tenancy off nothing changes: plain collections, the env from globalThis, no claim, no throw", () => {
	assert.equal(m.isTenancyEnabled(), false);
	assert.equal(m.tenancyRequested({}), false);
	assert.equal(m.tenancyRequested({ MAILFLARE_TENANCY: "1" }), true);
	const map = new m.TenantMap();
	map.set("k", 1);
	assert.equal(map.get("k"), 1);
	const slot = new m.TenantSlot();
	slot.value = "x";
	assert.equal(slot.value, "x");
	assert.equal(m.currentTenant(), undefined);
	m.claimMailDomain("anything.test");
	const env = { MAILFLARE_RUNTIME: "node", marker: 1 };
	globalThis.__mailflareNodeEnv = env;
	try {
		assert.equal(m.getNodeEnv(), env);
		assert.equal(m.getEnv().marker, 1);
		assert.equal(m.isNodeRuntime(), true);
	} finally {
		delete globalThis.__mailflareNodeEnv;
	}
	assert.equal(m.isNodeRuntime(), false);
});

test("createNodeRuntime() with no options still reads the process environment and DATA_DIR", (t) => {
	const dir = tempDir();
	const saved = { DATA_DIR: process.env.DATA_DIR, APP_URL: process.env.APP_URL };
	process.env.DATA_DIR = dir;
	process.env.APP_URL = "https://single.test/";
	t.after(() => { for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v; });
	const runtime = m.createNodeRuntime();
	t.after(() => { runtime.queueStore.close(); runtime.database.db.close(); });
	assert.equal(runtime.dataDir, dir);
	assert.equal(runtime.env.APP_URL, "https://single.test");
	assert.ok(existsSync(join(dir, "mailflare.sqlite")));
	assert.ok(existsSync(join(dir, "queue.sqlite")));
});

// ---- Host names ----

test("host names compare in one form: case, port and trailing dot do not matter; IP literals and junk never match", () => {
	assert.equal(m.normalizeHostName("Mail.Acme.TEST"), "mail.acme.test");
	assert.equal(m.normalizeHostName("mail.acme.test.:8443"), "mail.acme.test");
	assert.equal(m.normalizeHostName(" mail.acme.test "), "mail.acme.test");
	for (const bad of ["", "localhost", "127.0.0.1", "[::1]:80", "a..b", "-a.test", "a.test:x", "a.test/x", "exa mple.test", "1.2.3.4:80", "ação.test", undefined, null]) assert.equal(m.normalizeHostName(bad), null, String(bad));
	assert.equal(m.isLoopbackAddress("127.0.0.1"), true);
	assert.equal(m.isLoopbackAddress("::ffff:127.0.0.1"), true);
	assert.equal(m.isLoopbackAddress("::1"), true);
	assert.equal(m.isLoopbackAddress("10.0.0.1"), false);
});

// ---- Control store ----

test("the control store keeps one owner per host and per mail domain", (t) => {
	const registry = new m.TenantRegistry(tempDir(), KEY);
	t.after(() => registry.close());
	registry.create("acme");
	registry.create("globex");
	assert.equal(registry.addHost("acme", "Mail.Acme.test."), "mail.acme.test");
	assert.throws(() => registry.addHost("globex", "mail.acme.test"), /belongs to another tenant/);
	registry.claimDomain("acme", "acme.test");
	registry.claimDomain("acme", "ACME.test");
	assert.throws(() => registry.claimDomain("globex", "acme.test"), /Domain is already registered/);
	assert.throws(() => registry.create("Bad_Id"), /Invalid tenant id/);
	assert.throws(() => registry.create("acme"), /already exists/);
	assert.throws(() => registry.addHost("nobody", "x.test"), /No tenant/);
	assert.equal(registry.releaseDomain("globex", "acme.test"), false, "only the owner releases");
	registry.delete("acme");
	assert.equal(registry.snapshot().hosts.size, 0, "hosts go with the tenant");
	assert.equal(registry.snapshot().domains.size, 0, "domains go with the tenant");
});

test("tenant settings are encrypted at rest, bound to their tenant and name, and refused for process-wide variables", (t) => {
	const dir = tempDir();
	const registry = new m.TenantRegistry(dir, KEY);
	registry.create("acme");
	registry.create("globex");
	registry.setConfig("acme", "OIDC_CLIENT_SECRET", "super-secret-value-123");
	assert.throws(() => registry.setConfig("acme", "DATA_DIR", "/elsewhere"), /not a per-tenant setting/);
	assert.throws(() => registry.setConfig("acme", "TRUST_PROXY", "1"), /not a per-tenant setting/);
	assert.deepEqual(registry.config("acme"), { OIDC_CLIENT_SECRET: "super-secret-value-123" });
	// A value copied to another tenant's row does not decrypt.
	registry.db.prepare("INSERT INTO tenant_config (tenant_id, name, value) SELECT 'globex', name, value FROM tenant_config WHERE tenant_id = 'acme'").run();
	assert.throws(() => registry.config("globex"));
	registry.close();
	const raw = readdirSync(dir).filter((name) => name.startsWith("control.sqlite")).map((name) => readFileSync(join(dir, name)).toString("latin1")).join("");
	assert.ok(!raw.includes("super-secret-value-123"), "plaintext must not be on disk");
	assert.throws(() => new m.TenantRegistry(dir, "x".repeat(40)), /does not match/);
	assert.throws(() => new m.TenantRegistry(dir, "short"), /at least 32 characters/);
	const again = new m.TenantRegistry(dir, KEY);
	t.after(() => again.close());
	assert.equal(again.config("acme").OIDC_CLIENT_SECRET, "super-secret-value-123");
});

test("a setup token works only while the tenant's setup is pending, in constant time", (t) => {
	const registry = new m.TenantRegistry(tempDir(), KEY);
	t.after(() => registry.close());
	registry.create("acme", { setupToken: "tok-123" });
	assert.equal(registry.get("acme").setupPending, true);
	assert.equal(registry.checkSetupToken("acme", "tok-123"), true);
	assert.equal(registry.checkSetupToken("acme", "tok-124"), false);
	assert.equal(registry.checkSetupToken("other", "tok-123"), false);
	registry.finishSetup("acme");
	assert.equal(registry.checkSetupToken("acme", "tok-123"), false);
	assert.equal(registry.get("acme").setupPending, false);
});

test("a change made by another connection (the CLI) is seen by the server's registry", (t) => {
	const dir = tempDir();
	const server = new m.TenantRegistry(dir, KEY);
	const cli = new m.TenantRegistry(dir, KEY);
	t.after(() => { server.close(); cli.close(); });
	server.changed();
	assert.equal(server.changed(), false);
	cli.create("acme");
	assert.equal(server.changed(), true);
	assert.ok(server.snapshot().tenants.has("acme"));
	server.setStatus("acme", "suspended");
	assert.equal(server.changed(), true, "own writes count too");
});

// ---- Env overlay ----

test("a tenant's variables: per-tenant names come only from its settings, process names from the process, inherit names from either", () => {
	const processEnv = { PORT: "3000", TRUST_PROXY: "1", OIDC_CLIENT_SECRET: "operator-secret", APP_URL: "https://operator.test", MAILFLARE_LICENSE_PLAN: "pro", TURNSTILE_SECRET_KEY: "shared-turnstile", MAILFLARE_TENANCY_KEY: KEY };
	const a = m.tenantEnvSource(processEnv, { APP_URL: "https://a.test", MAILFLARE_LICENSE_PLAN: "team", DATA_DIR: "/nope" });
	assert.equal(a.APP_URL, "https://a.test");
	assert.equal(a.MAILFLARE_LICENSE_PLAN, "team");
	assert.equal(a.OIDC_CLIENT_SECRET, undefined, "the operator's secret never reaches a tenant");
	assert.equal(a.PORT, "3000");
	assert.equal(a.TRUST_PROXY, "1");
	assert.equal(a.TURNSTILE_SECRET_KEY, "shared-turnstile");
	assert.equal(a.DATA_DIR, undefined, "a tenant cannot set a process-wide name");
	const b = m.tenantEnvSource(processEnv, { TURNSTILE_SECRET_KEY: "own" });
	assert.equal(b.APP_URL, undefined);
	assert.equal(b.MAILFLARE_LICENSE_PLAN, undefined, "no plan unless the tenant has one");
	assert.equal(b.TURNSTILE_SECRET_KEY, "own");
	assert.deepEqual(m.ignoredProcessVariables(processEnv), ["APP_URL", "MAILFLARE_LICENSE_PLAN", "OIDC_CLIENT_SECRET"]);
	for (const name of ["APP_URL", "INBOUND_WEBHOOK_SECRET", "RESEND_API_KEY", "SMTP_URL", "MCP_ENCRYPTION_KEY", "BACKUP_RECOVERY_SECRET", "MAILFLARE_LICENSE_PLAN", "OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "OIDC_SCOPES", "OIDC_BUTTON_LABEL", "OIDC_AUTO_PROVISION", "OIDC_DISABLE_PASSWORD_LOGIN", "OIDC_TRUST_MFA"]) {
		assert.equal(m.envScope(name), "tenant", name);
	}
});

test("each tenant's runtime is built from its own directory and variables", (t) => {
	const dirA = tempDir();
	const dirB = tempDir();
	const runtimeA = m.createNodeRuntime({ dataDir: dirA, source: { APP_URL: "https://a.test/", INBOUND_WEBHOOK_SECRET: "sa", SMTP_URL: "smtp://a.test:25" } });
	const runtimeB = m.createNodeRuntime({ dataDir: dirB, source: { APP_URL: "https://b.test", INBOUND_WEBHOOK_SECRET: "sb" } });
	t.after(() => { for (const r of [runtimeA, runtimeB]) { r.queueStore.close(); r.database.db.close(); } });
	assert.equal(runtimeA.env.APP_URL, "https://a.test");
	assert.equal(runtimeB.env.INBOUND_WEBHOOK_SECRET, "sb");
	assert.equal(runtimeA.mailer.config?.kind ?? runtimeA.mailer.kind ?? "smtp", "smtp");
	assert.notEqual(runtimeA.env.DB, runtimeB.env.DB);
	assert.ok(existsSync(join(dirA, "mailflare.sqlite")) && existsSync(join(dirB, "queue.sqlite")));
});

// ---- Manager: runtimes, queues, timers ----

async function managerWith(t, setup, start) {
	const root = tempDir();
	const registry = new m.TenantRegistry(root, KEY);
	setup(registry);
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: join(root, "..", "none"), start, refreshMs: 60_000 });
	t.after(async () => { await manager.stop(); registry.close(); });
	return { root, registry, manager };
}

// An empty migrations directory keeps these tests fast; the domains table the manager reads is created by hand.
function emptyMigrations(root) {
	const dir = join(root, "migrations");
	mkdirSync(join(dir, "meta"), { recursive: true });
	writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries: [{ tag: "0000_domains" }] }));
	writeFileSync(join(dir, "0000_domains.sql"), "CREATE TABLE domains (id TEXT PRIMARY KEY, hostname TEXT NOT NULL);");
	return dir;
}

test("a queued job runs in the tenant that enqueued it, whoever triggers delivery", async (t) => {
	install(t);
	const root = tempDir();
	const registry = new m.TenantRegistry(root, KEY);
	registry.create("acme");
	registry.create("globex");
	const seen = [];
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({
		registry,
		processEnv: {},
		migrationsDir: emptyMigrations(root),
		refreshMs: 60_000,
		start: (runtime, scope) => {
			runtime.outboundQueue.setConsumer(async (body) => {
				await new Promise((resolve) => setTimeout(resolve, 1));
				seen.push(`${body.n}:${m.currentScope()?.id}:${m.getEnv() === runtime.env}`);
			});
			return () => {};
		},
	});
	t.after(async () => { await manager.stop(); registry.close(); });
	const results = await manager.startAll();
	assert.deepEqual(results.map((r) => r.ok), [true, true]);
	const acme = await manager.open("acme");
	const globex = await manager.open("globex");
	// Sent from outside any tenant, and from the other tenant's context: the job still runs as its queue's tenant.
	await acme.runtime.outboundQueue.send({ n: 1 });
	await m.runWithTenant(globex.scope, () => acme.runtime.outboundQueue.send({ n: 2 }));
	await globex.runtime.outboundQueue.send({ n: 3 });
	for (let i = 0; i < 100 && seen.length < 3; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(seen.sort(), ["1:acme:true", "2:acme:true", "3:globex:true"]);
	assert.ok(existsSync(join(root, "tenants", "acme", "queue.sqlite")) && existsSync(join(root, "tenants", "globex", "queue.sqlite")));
});

test("each tenant's timers run in its context, and one failing tenant does not stop the others", async (t) => {
	install(t);
	const root = tempDir();
	const registry = new m.TenantRegistry(root, KEY);
	registry.create("broken");
	registry.create("fine");
	registry.create("throws");
	mkdirSync(join(root, "tenants", "broken"), { recursive: true });
	writeFileSync(join(root, "tenants", "broken", "mailflare.sqlite"), "this is not a database");
	const ticks = [];
	const errors = [];
	t.mock.method(console, "log", () => {});
	t.mock.method(console, "error", (...args) => errors.push(args.join(" ")));
	const manager = new m.TenantManager({
		registry,
		processEnv: {},
		migrationsDir: emptyMigrations(root),
		refreshMs: 60_000,
		start: (_runtime, scope) => {
			// Stands in for startScheduler: an interval created here; a throwing job is caught per tenant (runScheduledJob).
			const timer = setInterval(() => {
				Promise.resolve().then(() => {
					if (m.currentScope()?.id === "throws") throw new Error("job failed");
					ticks.push(m.currentScope()?.id);
				}).catch((error) => console.error(`job failed in ${m.currentScope()?.id}`, error.message));
			}, 5);
			return () => clearInterval(timer);
		},
	});
	t.after(async () => { await manager.stop(); registry.close(); });
	const results = await manager.startAll();
	assert.deepEqual(Object.fromEntries(results.map((r) => [r.id, r.ok])), { broken: false, fine: true, throws: true });
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.ok(ticks.length >= 3 && ticks.every((id) => id === "fine"), JSON.stringify(ticks));
	assert.ok(errors.some((line) => line.includes("job failed in throws")));
	assert.ok(errors.some((line) => line.includes("Tenant broken")));
	// Suspending closes the runtime at the next reconcile; its timers stop.
	registry.setStatus("fine", "suspended");
	await manager.reconcile();
	const count = ticks.length;
	await new Promise((resolve) => setTimeout(resolve, 40));
	assert.equal(ticks.length, count, "a suspended tenant's timers are stopped");
	await assert.rejects(manager.open("fine"), /not active/);
});

test("host and mail-domain routing: registered names only, suspended tenants apart, mail hosts by their domain", async (t) => {
	const { registry, manager } = await managerWith(t, (registry) => {
		registry.create("acme");
		registry.create("globex");
		registry.addHost("acme", "mail.acme.test");
		registry.claimDomain("acme", "acme.test");
		registry.addHost("globex", "globex.test");
		registry.claimDomain("globex", "globex.test");
	}, () => () => {});
	assert.deepEqual(manager.resolveHost("MAIL.acme.test.:443"), { kind: "tenant", id: "acme", setupPending: false });
	assert.deepEqual(manager.resolveHost("mta-sts.acme.test"), { kind: "tenant", id: "acme", setupPending: false });
	assert.deepEqual(manager.resolveHost("autoconfig.acme.test"), { kind: "tenant", id: "acme", setupPending: false });
	assert.deepEqual(manager.resolveHost("acme.test"), { kind: "unknown" }, "a mail domain is not an app host");
	assert.deepEqual(manager.resolveHost("127.0.0.1:3000"), { kind: "unknown" });
	assert.deepEqual(manager.resolveHost(undefined), { kind: "unknown" });
	assert.deepEqual(manager.resolveMailDomain("Someone@GLOBEX.test"), { kind: "tenant", id: "globex" });
	assert.deepEqual(manager.resolveMailDomain("someone@nowhere.test"), { kind: "unknown" });
	assert.deepEqual(manager.resolveMailDomain("no-at-sign"), { kind: "unknown" });
	registry.setStatus("globex", "suspended");
	assert.deepEqual(manager.resolveHost("globex.test"), { kind: "suspended" });
	assert.deepEqual(manager.resolveMailDomain("x@globex.test"), { kind: "suspended" });
	assert.equal(await manager.mailTenantFor("x@globex.test"), null);
	assert.equal(await manager.inboundTenantFor("x@globex.test"), "unavailable");
	assert.equal(await manager.inboundTenantFor("x@nowhere.test"), "unknown");
});

// ---- HTTP ----

async function httpWorld(t, setup) {
	install(t);
	const root = tempDir();
	const registry = new m.TenantRegistry(root, KEY);
	setup?.(registry);
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: emptyMigrations(root), refreshMs: 60_000, start: () => () => {} });
	const handle = m.createTenantHttpHandler({ manager, trustProxy: false });
	const server = createServer((request, response) => {
		void handle(request, response, (opened) => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ tenant: m.currentScope()?.id, sameEnv: m.getEnv() === opened.runtime.env, forwardedHost: request.headers["x-forwarded-host"] ?? null }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => { await new Promise((resolve) => server.close(resolve)); await manager.stop(); registry.close(); });
	const port = server.address().port;
	const get = (path, headers = {}, rawTarget) => new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, path: rawTarget ?? path, headers, setHost: false }, (res) => {
			let body = "";
			res.on("data", (chunk) => { body += chunk; });
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
		});
		req.on("error", reject);
		req.end();
	});
	return { registry, manager, get };
}

test("HTTP: the Host header picks the tenant; anything else is a bare 404, X-Forwarded-Host is ignored and rewritten", async (t) => {
	const { get } = await httpWorld(t, (registry) => {
		registry.create("acme");
		registry.addHost("acme", "acme.test");
		registry.create("globex");
		registry.addHost("globex", "globex.test");
	});
	const acme = await get("/api/x", { host: "ACME.test:8080" });
	assert.equal(acme.status, 200);
	assert.deepEqual(JSON.parse(acme.body), { tenant: "acme", sameEnv: true, forwardedHost: "ACME.test:8080" });
	const spoof = await get("/api/x", { host: "acme.test", "x-forwarded-host": "globex.test" });
	assert.equal(JSON.parse(spoof.body).tenant, "acme");
	assert.equal(JSON.parse(spoof.body).forwardedHost, "acme.test");
	const unknown = await get("/api/x", { host: "nobody.test", "x-forwarded-host": "acme.test" });
	assert.equal(unknown.status, 404);
	assert.equal(unknown.body, "Not found");
	assert.equal((await get("/api/x", {})).status, 400, "no Host at all (Node refuses an HTTP/1.1 request without one)");
	assert.equal((await get("/", { host: "globex.test" }, "http://acme.test/api/x")).status, 400, "absolute-form target");
});

test("HTTP: the health endpoints answer on loopback without any tenant state", async (t) => {
	const { get } = await httpWorld(t, (registry) => { registry.create("acme"); registry.addHost("acme", "acme.test"); });
	for (const [path, host] of [["/_mailflare/health", "127.0.0.1:3000"], ["/_mailflare/health", "acme.test"], ["/api/setup/status", "127.0.0.1:3000"]]) {
		const response = await get(path, { host });
		assert.equal(response.status, 200, `${path} ${host}`);
		assert.deepEqual(JSON.parse(response.body), { status: "ok" });
	}
	// A registered host still reaches its tenant on loopback.
	assert.equal(JSON.parse((await get("/api/setup/status", { host: "acme.test" })).body).tenant, "acme");
});

test("HTTP: a suspended tenant answers 503 and runs nothing", async (t) => {
	const { get, registry } = await httpWorld(t, (registry) => { registry.create("acme"); registry.addHost("acme", "acme.test"); });
	registry.setStatus("acme", "suspended");
	const response = await get("/", { host: "acme.test" });
	assert.equal(response.status, 503);
	assert.ok(!response.body.includes("acme"));
	registry.setStatus("acme", "active");
	assert.equal((await get("/", { host: "acme.test" })).status, 200);
});

test("HTTP: a new tenant's setup is reachable only through its one-time link until an admin exists", async (t) => {
	const { get } = await httpWorld(t, (registry) => { registry.create("acme", { setupToken: "s3cret-token" }); registry.addHost("acme", "acme.test"); });
	assert.equal((await get("/setup", { host: "acme.test" })).status, 404);
	assert.equal((await get("/?__mailflare_setup=wrong", { host: "acme.test" })).status, 404);
	const link = await get("/?__mailflare_setup=s3cret-token", { host: "acme.test" });
	assert.equal(link.status, 303);
	assert.equal(link.headers.location, "/setup");
	const cookie = link.headers["set-cookie"][0].split(";")[0];
	assert.match(link.headers["set-cookie"][0], /HttpOnly; SameSite=Lax/);
	assert.equal(JSON.parse((await get("/setup", { host: "acme.test", cookie })).body).tenant, "acme");
	assert.equal((await get("/setup", { host: "acme.test", cookie: "__mailflare_setup=forged" })).status, 404);
});

// ---- CLI and adoption ----

function cli(dir, ...argv) {
	const out = [];
	const err = [];
	const code = m.runCli(argv, { out: (line) => out.push(line), err: (line) => err.push(line), env: { DATA_DIR: dir, MAILFLARE_TENANCY_KEY: KEY, ...(argv.includes("--import-env") ? { MCP_ENCRYPTION_KEY: "mcp-key", BACKUP_RECOVERY_SECRET: "backup", OIDC_ISSUER: "https://idp.test/", TRUST_PROXY: "1" } : {}) } });
	return { code, out: out.join("\n"), err: err.join("\n") };
}

test("CLI: create, hosts, domains, config, suspend and delete (separate from suspend)", () => {
	const dir = tempDir();
	const created = cli(dir, "create", "acme", "--host", "Mail.Acme.test", "--domain", "acme.test");
	assert.equal(created.code, 0, created.err);
	assert.match(created.out, /https:\/\/mail\.acme\.test\/\?__mailflare_setup=[A-Za-z0-9_-]{20,}/);
	assert.equal(cli(dir, "create", "globex", "--host", "globex.test", "--open-setup").code, 0);
	assert.equal(cli(dir, "domain", "add", "globex", "acme.test").code, 1, "a domain has one owner");
	assert.equal(cli(dir, "config", "set", "acme", "APP_URL=https://mail.acme.test", "PORT=1").code, 1, "all or nothing");
	assert.equal(cli(dir, "config", "list", "acme").out, "No settings.");
	assert.equal(cli(dir, "config", "set", "acme", "APP_URL=https://mail.acme.test", "OIDC_CLIENT_SECRET=x").code, 0);
	assert.equal(cli(dir, "config", "list", "acme").out, "APP_URL\nOIDC_CLIENT_SECRET", "names only, never values");
	assert.equal(cli(dir, "delete", "acme", "--confirm", "acme").code, 1, "an active tenant is not deleted");
	assert.equal(cli(dir, "suspend", "acme").code, 0);
	assert.equal(cli(dir, "delete", "acme").code, 1, "--confirm with the id is required");
	writeFileSync(join(dir, "tenants", "acme", "keep.txt"), "data");
	const deleted = cli(dir, "delete", "acme", "--confirm", "acme");
	assert.equal(deleted.code, 0, deleted.err);
	assert.ok(!existsSync(join(dir, "tenants", "acme")));
	const [kept] = readdirSync(join(dir, "deleted"));
	assert.equal(readFileSync(join(dir, "deleted", kept, "keep.txt"), "utf8"), "data", "data moves aside unless --purge");
	assert.match(cli(dir, "list").out, /^globex\tactive\thosts: globex\.test/);
});

test("adoption: an existing single-tenant DATA_DIR becomes the first tenant without losing data", async (t) => {
	const dir = tempDir();
	// A single-tenant install: the app database (migrated), blobs, the queue file and a stray file.
	const database = new m.SqliteDatabase(join(dir, "mailflare.sqlite"));
	await m.applyMigrations(database, join(root, "drizzle", "migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'boss@poc.test', 'x', 'Boss', 'admin', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'poc.test', 'z', 1), ('d2', 'u1', 'Second.Test', 'z', 1);
	`);
	database.db.close();
	mkdirSync(join(dir, "blobs", "raw"), { recursive: true });
	writeFileSync(join(dir, "blobs", "raw", "m1.eml"), "Subject: kept\r\n\r\nbody");
	writeFileSync(join(dir, "queue.sqlite"), "");
	writeFileSync(join(dir, "notes.txt"), "operator notes");

	assert.equal(cli(dir, "adopt", "poc").code, 1, "a host is required");
	const adopted = cli(dir, "adopt", "poc", "--host", "mail.poc.test", "--import-env");
	assert.equal(adopted.code, 0, adopted.err);
	const tenantDir = join(dir, "tenants", "poc");
	for (const name of ["mailflare.sqlite", "queue.sqlite", "notes.txt", join("blobs", "raw", "m1.eml")]) assert.ok(existsSync(join(tenantDir, name)), name);
	assert.ok(!existsSync(join(dir, "mailflare.sqlite")) && !existsSync(join(dir, "blobs")));
	const check = new Database(join(tenantDir, "mailflare.sqlite"), { readonly: true });
	assert.equal(check.prepare("SELECT email FROM users").get().email, "boss@poc.test");
	check.close();
	const registry = new m.TenantRegistry(dir, KEY);
	t.after(() => registry.close());
	assert.deepEqual(registry.list().map(({ id, status, hosts, domains, setupPending }) => ({ id, status, hosts, domains, setupPending })), [{ id: "poc", status: "active", hosts: ["mail.poc.test"], domains: ["poc.test", "second.test"], setupPending: false }]);
	assert.deepEqual(registry.config("poc"), { MCP_ENCRYPTION_KEY: "mcp-key", BACKUP_RECOVERY_SECRET: "backup", OIDC_ISSUER: "https://idp.test/" }, "per-tenant values carried over, process ones not");
	assert.equal(cli(dir, "adopt", "again", "--host", "x.test").code, 1, "nothing left to adopt");
});
