import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// rc2 P5 (docs/relatorios/seguranca-fork-mailflare.md, B4, B9 and the spam lookup cache): the setup token never
// travels in a query string (it would land in proxy access logs) and its link is short-lived; a tenant's refusal
// text names no other tenant's domain; a new tenant that reuses a deleted tenant's id starts with no in-memory
// state; the control store and tenant directories are owner-only; the spam lookup cache is per tenant.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "node_modules", "mailflare-rc2-tenancy-setup-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	bundle: true, platform: "node", format: "esm", target: "node22", tsconfig: join(root, "tsconfig.json"), packages: "external", logLevel: "silent",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	stdin: {
		contents: `
			export { installTenancy, uninstallTenancy, runWithTenant } from "./server/tenancy/context.ts";
			export { TenantMap, TenantSet, TenantSlot, claimMailDomain } from "./src/lib/tenancy/index.ts";
			export { TenantRegistry } from "./server/tenancy/registry.ts";
			export { TenantManager } from "./server/tenancy/manager.ts";
			export { createTenantHttpHandler } from "./server/tenancy/http.ts";
			export { domainHooks } from "./server/tenancy/index.ts";
			export { runCli } from "./server/tenancy/cli.ts";
			export { cachedLookup } from "./src/lib/spam/lookup-cache.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-tenancy-setup-entry.ts",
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

function install(t, ...hooks) {
	m.installTenancy(...(hooks.length ? hooks : [() => {}]));
	t.after(() => m.uninstallTenancy());
}

function cli(dir, ...argv) {
	const out = [];
	const err = [];
	const code = m.runCli(argv, { out: (line) => out.push(line), err: (line) => err.push(line), env: { DATA_DIR: dir, MAILFLARE_TENANCY_KEY: KEY } });
	return { code, out: out.join("\n"), err: err.join("\n") };
}

// An empty migrations directory keeps these tests fast; the domains table the manager reads is created by hand.
function emptyMigrations(base) {
	const dir = join(base, "migrations");
	mkdirSync(join(dir, "meta"), { recursive: true });
	writeFileSync(join(dir, "meta", "_journal.json"), JSON.stringify({ entries: [{ tag: "0000_domains" }] }));
	writeFileSync(join(dir, "0000_domains.sql"), "CREATE TABLE domains (id TEXT PRIMARY KEY, hostname TEXT NOT NULL);");
	return dir;
}

async function httpWorld(t, setup) {
	install(t);
	const base = tempDir();
	const registry = new m.TenantRegistry(base, KEY);
	setup(registry, base);
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: emptyMigrations(base), refreshMs: 60_000, start: () => () => {} });
	const handle = m.createTenantHttpHandler({ manager, trustProxy: false });
	const server = createServer((request, response) => {
		void handle(request, response, () => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(JSON.stringify({ served: true }));
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(async () => { await new Promise((resolve) => server.close(resolve)); await manager.stop(); registry.close(); });
	const port = server.address().port;
	const send = (method, path, headers = {}, body) => new Promise((resolve, reject) => {
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: { ...(body ? { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) } : {}), ...headers }, setHost: false }, (res) => {
			let text = "";
			res.on("data", (chunk) => { text += chunk; });
			res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
		});
		req.on("error", reject);
		req.end(body);
	});
	return { registry, base, send };
}

// ---- B4 ----

test("the setup token in the query string is refused, and sets no cookie", async (t) => {
	const { send } = await httpWorld(t, (registry) => { registry.create("acme", { setupToken: "s3cret-token", setupExpiresAt: Date.now() + 3_600_000 }); registry.addHost("acme", "acme.test"); });
	for (const path of ["/?__mailflare_setup=s3cret-token", "/setup?__mailflare_setup=s3cret-token", "/_mailflare/setup?__mailflare_setup=s3cret-token"]) {
		const res = await send("GET", path, { host: "acme.test" });
		assert.equal(res.status, 404, path);
		assert.equal(res.headers["set-cookie"], undefined, path);
	}
});

test("the setup token is accepted by POST (the link carries it in the fragment), and the cookie lives no longer than the link", async (t) => {
	const expiresAt = Date.now() + 2 * 3_600_000;
	const { send } = await httpWorld(t, (registry) => {
		registry.create("acme", { setupToken: "s3cret-token", setupExpiresAt: expiresAt });
		registry.addHost("acme", "acme.test");
		registry.create("globex");
		registry.addHost("globex", "globex.test");
	});
	// The page that reads the fragment is the same static page on every host, known or not: it tells nothing about tenants.
	const page = await send("GET", "/_mailflare/setup", { host: "acme.test" });
	assert.equal(page.status, 200);
	assert.match(page.headers["content-type"], /text\/html/);
	assert.match(page.headers["content-security-policy"], /default-src 'none'/);
	assert.ok(!page.text.includes("s3cret-token"));
	assert.equal((await send("GET", "/_mailflare/setup", { host: "nobody.test" })).text, page.text);
	assert.equal((await send("POST", "/_mailflare/setup", { host: "acme.test" }, "token=wrong")).status, 404);
	assert.equal((await send("POST", "/_mailflare/setup", { host: "globex.test" }, "token=s3cret-token")).status, 404, "another tenant's host");
	assert.equal((await send("POST", "/_mailflare/setup", { host: "nobody.test" }, "token=s3cret-token")).status, 404);
	const ok = await send("POST", "/_mailflare/setup", { host: "acme.test" }, "token=s3cret-token");
	assert.equal(ok.status, 303);
	assert.equal(ok.headers.location, "/setup");
	const cookie = ok.headers["set-cookie"][0];
	assert.match(cookie, /HttpOnly; SameSite=Lax/);
	const maxAge = Number(cookie.match(/Max-Age=(\d+)/)[1]);
	assert.ok(maxAge <= 2 * 3600 && maxAge > 2 * 3600 - 60, cookie);
	assert.equal(JSON.parse((await send("GET", "/setup", { host: "acme.test", cookie: cookie.split(";")[0] })).text).served, true);
});

test("a new setup link is short-lived (24 h unless set) and carries the token in the fragment, never in the query", (t) => {
	const dir = tempDir();
	const before = Date.now();
	const created = cli(dir, "create", "acme", "--host", "acme.test");
	assert.equal(created.code, 0, created.err);
	const link = created.out.match(/https:\/\/\S+/)[0];
	assert.match(link, /^https:\/\/acme\.test\/_mailflare\/setup#__mailflare_setup=[A-Za-z0-9_-]{20,}$/);
	const expires = Date.parse(created.out.match(/expires (\S+)\)/)[1]);
	assert.ok(Math.abs(expires - (before + 24 * 3_600_000)) < 5_000, created.out);
	const again = cli(dir, "setup-link", "acme", "--host", "acme.test");
	assert.match(again.out, /https:\/\/acme\.test\/_mailflare\/setup#__mailflare_setup=/);
});

// ---- B9 ----

test("the error a tenant sees does not cite another tenant's domain", (t) => {
	const registry = new m.TenantRegistry(tempDir(), KEY);
	t.after(() => registry.close());
	registry.create("acme");
	registry.create("globex");
	registry.claimDomain("globex", "globex-secret.test");
	install(t, ...m.domainHooks(registry));
	const refusal = (hostname) => {
		try {
			m.runWithTenant({ id: "acme", env: {} }, () => m.claimMailDomain(hostname));
		} catch (error) {
			return error.message;
		}
		return "accepted";
	};
	const answers = ["globex-secret.test", "sub.globex-secret.test", "unclaimed-by-anyone.test"].map(refusal);
	for (const answer of answers) assert.ok(!answer.includes("globex"), answer);
	assert.equal(new Set(answers).size, 1, `taken, related and free answer alike: ${JSON.stringify(answers)}`);
});

test("a new tenant with a repeated id does not inherit the deleted tenant's in-memory state", async (t) => {
	install(t);
	const base = tempDir();
	const registry = new m.TenantRegistry(base, KEY);
	registry.create("gamma");
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: emptyMigrations(base), refreshMs: 60_000, start: () => () => {} });
	t.after(async () => { await manager.stop(); registry.close(); });
	const map = new m.TenantMap();
	const set = new m.TenantSet();
	const slot = new m.TenantSlot();
	const first = await manager.open("gamma");
	m.runWithTenant(first.scope, () => { map.set("session", "old-tenant"); set.add("seen"); slot.value = "old"; });
	registry.setStatus("gamma", "suspended");
	await manager.reconcile();
	registry.delete("gamma");
	registry.create("gamma");
	await manager.reconcile();
	const second = await manager.open("gamma");
	assert.notEqual(second, first);
	m.runWithTenant(second.scope, () => {
		assert.equal(map.get("session"), undefined);
		assert.equal(set.has("seen"), false);
		assert.equal(slot.value, undefined);
	});
});

test("a tenant deleted and created again between two registry checks gets a new runtime, not the old one", async (t) => {
	install(t);
	const base = tempDir();
	const registry = new m.TenantRegistry(base, KEY);
	registry.create("gamma");
	t.mock.method(console, "log", () => {});
	const manager = new m.TenantManager({ registry, processEnv: {}, migrationsDir: emptyMigrations(base), refreshMs: 60_000, start: () => () => {} });
	t.after(async () => { await manager.stop(); registry.close(); });
	const map = new m.TenantMap();
	const first = await manager.open("gamma");
	m.runWithTenant(first.scope, () => map.set("session", "old-tenant"));
	// No reconcile in between: the new tenant starts at generation 0 again, like the old one.
	registry.setStatus("gamma", "suspended");
	registry.delete("gamma");
	registry.create("gamma");
	const second = await manager.open("gamma");
	assert.notEqual(second, first, "the deleted tenant's runtime served the new one");
	assert.equal(manager.isServing(first), false);
	m.runWithTenant(second.scope, () => assert.equal(map.get("session"), undefined));
});

test("the control store and tenant directories are owner-only (0700 / 0600)", { skip: process.platform === "win32" ? "POSIX modes do not apply on Windows" : false }, (t) => {
	const dir = join(tempDir(), "data");
	const registry = new m.TenantRegistry(dir, KEY);
	registry.close();
	assert.equal(statSync(dir).mode & 0o777, 0o700);
	assert.equal(statSync(join(dir, "control.sqlite")).mode & 0o777, 0o600);
	assert.equal(cli(dir, "create", "acme", "--host", "acme.test").code, 0);
	assert.equal(statSync(join(dir, "tenants")).mode & 0o777, 0o700);
	assert.equal(statSync(join(dir, "tenants", "acme")).mode & 0o777, 0o700);
});

// ---- Spam lookup cache ----

test("the spam lookup cache is per tenant: one tenant's result is never served to another", async (t) => {
	install(t);
	const scopeA = Object.freeze({ id: "a", env: {} });
	const scopeB = Object.freeze({ id: "b", env: {} });
	const key = `rc2-p5-${Date.now()}`;
	assert.equal(await m.runWithTenant(scopeA, () => m.cachedLookup(undefined, key, () => 600, async () => "listed-by-a")), "listed-by-a");
	assert.equal(await m.runWithTenant(scopeB, () => m.cachedLookup(undefined, key, () => 600, async () => "clean-for-b")), "clean-for-b");
	assert.equal(await m.runWithTenant(scopeA, () => m.cachedLookup(undefined, key, () => 600, async () => "reloaded")), "listed-by-a", "still cached for a");
});

test("with tenancy off the spam lookup cache works as before", async () => {
	const key = `rc2-p5-off-${Date.now()}`;
	let loads = 0;
	const load = async () => { loads += 1; return loads; };
	assert.equal(await m.cachedLookup(undefined, key, () => 600, load), 1);
	assert.equal(await m.cachedLookup(undefined, key, () => 600, load), 1);
});
