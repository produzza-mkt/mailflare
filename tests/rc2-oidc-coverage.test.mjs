import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L4 (devops docs/plano-seguranca-rc2.md, A2 (b) and the upstream `getUserFromSession` item).
// - A2: offboarding only reaches accounts it monitors. `listUncoveredAccounts` names the active accounts it does not
//   (not bound, unmonitored, bound without a refresh token, the exempt primary admin), for the admin listing and for
//   one log line (and audit row) a day. Per the owner's decision 2 there is no deadline for them
//   (no `OIDC_UNMONITORED_MAX_DAYS`): the listing only makes them visible.
// - `getUserFromSession` resolves no session of a disabled or deleted account, whoever calls it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(env){return env.DB.__db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.coverage.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(env){return env.__secret}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/lib/api/auth": "export async function requireSessionUser(){const u=globalThis.coverage.actor;return u?{user:u,error:null}:{user:null,error:Response.json({error:'Unauthorized'},{status:401})}}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(){return 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-coverage-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export * as offboarding from "./src/lib/auth/oidc/offboarding.ts";
			export { bindIdentity, recordProviderSignIn } from "./src/lib/auth/oidc/identities.ts";
			export { GET as adminList } from "./src/app/api/admin/oidc/accounts/route.ts";
			export { createSession, getUserFromSession } from "./src/lib/auth/session.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-coverage-entry.ts",
		loader: "ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	packages: "external",
	alias: { "@": join(root, "src"), "next/server": "next/server.js" },
	logLevel: "silent",
	plugins: [{ name: "rc2-oidc-coverage-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// The provider is never reached in these tests: discovery fails, which ends the access check run early.
globalThis.fetch = async () => { throw new TypeError("fetch failed"); };

const ISSUER = "https://idp-coverage.test/application/o/mailflare/";
let tenant;

/**
 * admin: primary admin, bound and with a refresh token (exempt unless OIDC_OFFBOARDING_PRIMARY_ADMIN=1).
 * alice: bound, monitored. bob: password only, never bound. carol: bound, unmonitored (provider sent no refresh token).
 * dave: bound and `active`, but the refresh token is gone. erin: disabled. frank: deleted. Neither of those two counts.
 */
async function setup(env = {}) {
	tenant?.sqlite.close();
	const { db, sqlite } = sqliteProxy({ schema });
	const insert = sqlite.prepare("INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, disabled, deleted_at, created_at) VALUES (?, ?, 'x', ?, ?, ?, ?, ?, 1)");
	insert.run("admin", "admin@a.test", "Admin", "admin", 1, 0, null);
	insert.run("alice", "alice@a.test", "Alice", "user", 0, 0, null);
	insert.run("bob", "bob@a.test", "Bob", "user", 0, 0, null);
	insert.run("carol", "carol@a.test", "Carol", "user", 0, 0, null);
	insert.run("dave", "dave@a.test", "Dave", "user", 0, 0, null);
	insert.run("erin", "erin@a.test", "Erin", "user", 0, 1, null);
	insert.run("frank", "frank@a.test", "Frank", "user", 0, 0, 5);
	tenant = {
		sqlite,
		env: {
			DB: { __db: db },
			__secret: "signing-secret-coverage",
			APP_URL: "https://mail.a.test",
			OIDC_ISSUER: ISSUER,
			OIDC_CLIENT_ID: "client-coverage",
			OIDC_CLIENT_SECRET: "client-secret",
			OIDC_OFFBOARDING: "1",
			...env,
		},
		audit: (action) => sqlite.prepare("SELECT * FROM audit_logs WHERE action = ? ORDER BY created_at").all(action),
	};
	globalThis.coverage = { env: tenant.env, actor: null };
	const signIn = async (userId, refreshToken) => {
		await app.bindIdentity(tenant.env, userId, ISSUER, `sub-${userId}`);
		await app.recordProviderSignIn(tenant.env, userId, { refreshToken, refreshExpiresIn: null });
	};
	await signIn("admin", "rt-admin");
	await signIn("alice", "rt-alice");
	await signIn("carol", null);
	await signIn("dave", "rt-dave");
	sqlite.exec("DELETE FROM oidc_refresh_tokens WHERE user_id = 'dave'");
	for (const id of ["erin", "frank"]) await signIn(id, null);
	return tenant;
}
after(() => { tenant?.sqlite.close(); delete globalThis.coverage; });

const byUser = (rows) => Object.fromEntries(rows.map((row) => [row.userId, row.reason]));

// ---- A2 (b): who offboarding does not cover -----------------------------------------------------------------

test("lista traz conta só de senha, unmonitored e admin primário", async () => {
	await setup();
	assert.equal(typeof app.offboarding.listUncoveredAccounts, "function", "listUncoveredAccounts exists");
	const rows = await app.offboarding.listUncoveredAccounts(tenant.env);
	assert.deepEqual(byUser(rows), {
		admin: "primary_admin_exempt",
		bob: "unbound",
		carol: "unmonitored",
		dave: "no_refresh_token",
	});
	assert.deepEqual(rows.map((row) => row.email), ["admin@a.test", "bob@a.test", "carol@a.test", "dave@a.test"], "ordered by address");
	const admin = rows.find((row) => row.userId === "admin");
	assert.equal(admin.isPrimaryAdmin, true);
	assert.ok(!rows.some((row) => "token" in row || "refreshToken" in row), "never a token");
});

test("cada linha diz se a conta tem vínculo e se tem senha, nunca o hash (rc3-ui)", async () => {
	await setup();
	tenant.sqlite.exec("UPDATE users SET password_hash = '$2a$04$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234' WHERE id = 'bob'");
	const rows = await app.offboarding.listUncoveredAccounts(tenant.env);
	const flags = Object.fromEntries(rows.map((row) => [row.userId, [row.linked, row.hasPassword]]));
	assert.deepEqual(flags, { admin: [true, false], bob: [false, true], carol: [true, false], dave: [true, false] });
	for (const row of rows) assert.deepEqual(Object.keys(row).sort(), ["email", "hasPassword", "isPrimaryAdmin", "linked", "reason", "userId"]);
	globalThis.coverage.actor = { id: "admin", email: "admin@a.test", role: "admin", isPrimaryAdmin: true, canManageUsers: true, disabled: false, deletedAt: null };
	const body = await (await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).json();
	assert.ok(!JSON.stringify(body).includes("$2a$"), "no hash in the answer");
	assert.equal(body.uncovered.find((row) => row.userId === "bob").hasPassword, true);
	globalThis.coverage.actor = { id: "alice", email: "alice@a.test", role: "user", isPrimaryAdmin: false, canManageUsers: false, disabled: false, deletedAt: null };
	assert.equal((await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).status, 403, "not for someone who cannot manage accounts");
});

test("com OIDC_OFFBOARDING_PRIMARY_ADMIN=1 o admin primário monitorado sai da lista; sem vínculo, aparece como os outros", async () => {
	await setup({ OIDC_OFFBOARDING_PRIMARY_ADMIN: "1" });
	assert.equal(typeof app.offboarding.listUncoveredAccounts, "function", "listUncoveredAccounts exists");
	assert.deepEqual(byUser(await app.offboarding.listUncoveredAccounts(tenant.env)), { bob: "unbound", carol: "unmonitored", dave: "no_refresh_token" });
	tenant.sqlite.exec("DELETE FROM oidc_identities WHERE user_id = 'admin'");
	assert.equal(byUser(await app.offboarding.listUncoveredAccounts(tenant.env)).admin, "unbound");
});

test("a listagem admin de contas OIDC traz as contas não cobertas (com o offboarding desligado, todas: rc2 F1)", async () => {
	await setup();
	globalThis.coverage.actor = { id: "admin", email: "admin@a.test", role: "admin", isPrimaryAdmin: true, canManageUsers: true, disabled: false, deletedAt: null };
	const body = await (await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).json();
	assert.ok(Array.isArray(body.uncovered), "uncovered is listed");
	assert.deepEqual(byUser(body.uncovered), { admin: "primary_admin_exempt", bob: "unbound", carol: "unmonitored", dave: "no_refresh_token" });
	tenant.env.OIDC_OFFBOARDING = "";
	const off = await (await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).json();
	assert.deepEqual(byUser(off.uncovered), { admin: "offboarding_disabled", alice: "offboarding_disabled", bob: "offboarding_disabled", carol: "offboarding_disabled", dave: "offboarding_disabled" }, "nothing is monitored with offboarding off: every active account is listed");
});

test("uma linha de log (e de auditoria) por dia com a contagem, mesmo quando o provedor não responde", async () => {
	await setup();
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		const t0 = new Date();
		const report = await app.offboarding.runOidcAccessChecks(tenant.env, t0);
		assert.equal(report.stopped, "discovery");
		const [row] = tenant.audit("auth.oidc_uncovered_accounts");
		assert.ok(row, "recorded");
		assert.deepEqual(JSON.parse(row.metadata), { count: 4, unbound: 1, unmonitored: 1, noRefreshToken: 1, primaryAdminExempt: 1 });
		assert.equal(warnings.filter((line) => /not covered by offboarding/.test(line)).length, 1);
		await app.offboarding.runOidcAccessChecks(tenant.env, new Date(t0.getTime() + 60_000));
		await app.offboarding.runOidcAccessChecks(tenant.env, new Date(t0.getTime() + 23 * 3_600_000));
		assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 1, "once a day, not every run");
		assert.equal(warnings.filter((line) => /not covered by offboarding/.test(line)).length, 1);
	} finally {
		console.warn = original;
	}
});

test("nenhuma conta descoberta: nenhuma linha", async () => {
	await setup({ OIDC_OFFBOARDING_PRIMARY_ADMIN: "1" });
	tenant.sqlite.exec("UPDATE users SET disabled = 1 WHERE id IN ('bob', 'carol', 'dave')");
	assert.equal(typeof app.offboarding.listUncoveredAccounts, "function", "listUncoveredAccounts exists");
	assert.deepEqual(await app.offboarding.listUncoveredAccounts(tenant.env), []);
	await app.offboarding.runOidcAccessChecks(tenant.env, new Date());
	assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 0);
});

// ---- getUserFromSession ---------------------------------------------------------------------------------------

test("sessão de conta desabilitada não resolve", async () => {
	await setup();
	const token = await app.createSession(tenant.env, "alice");
	assert.equal((await app.getUserFromSession(tenant.env, token))?.id, "alice");
	tenant.sqlite.exec("UPDATE users SET disabled = 1 WHERE id = 'alice'");
	assert.equal(await app.getUserFromSession(tenant.env, token), null);
	tenant.sqlite.exec("UPDATE users SET disabled = 0 WHERE id = 'alice'");
	assert.equal((await app.getUserFromSession(tenant.env, token))?.id, "alice", "re-enabled: the session that was kept works again");
});

test("sessão de conta apagada não resolve", async () => {
	await setup();
	const token = await app.createSession(tenant.env, "alice");
	tenant.sqlite.exec("UPDATE users SET deleted_at = 5 WHERE id = 'alice'");
	assert.equal(await app.getUserFromSession(tenant.env, token), null);
});
