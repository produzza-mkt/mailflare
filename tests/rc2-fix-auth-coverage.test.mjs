import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork, rc2 lot F1 (devops docs/plano-seguranca-rc2.md, revisão adversarial R1), item 8: with OIDC configured and
// offboarding off, no account is covered: a deactivation at the provider reaches nobody. The admin listing and the daily
// log line still say so, with every active account under the reason `offboarding_disabled`. The daily line then comes
// from its own scheduled job (`reportOidcCoverage`), because the access check run does nothing with offboarding off.
// Same harness as rc2-oidc-coverage.test.mjs.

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

const directory = mkdtempSync(join(root, "node_modules", "rc2-fix-auth-coverage-test-"));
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
		sourcefile: "rc2-fix-auth-coverage-entry.ts",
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
	plugins: [{ name: "rc2-fix-auth-coverage-mocks", setup(builder) {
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

const ALL_ACTIVE = { admin: "offboarding_disabled", alice: "offboarding_disabled", bob: "offboarding_disabled", carol: "offboarding_disabled", dave: "offboarding_disabled" };
const primaryAdmin = { id: "admin", email: "admin@a.test", role: "admin", isPrimaryAdmin: true, canManageUsers: true, disabled: false, deletedAt: null };
const list = async () => (await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).json();

test("F1-8: com OIDC e offboarding desligado, toda conta ativa está descoberta com o motivo offboarding_disabled", async () => {
	await setup({ OIDC_OFFBOARDING: "" });
	assert.deepEqual(byUser(await app.offboarding.listUncoveredAccounts(tenant.env)), ALL_ACTIVE);
});

test("F1-8: a listagem admin traz as contas descobertas mesmo com o offboarding desligado; sem OIDC, nenhuma", async () => {
	await setup({ OIDC_OFFBOARDING: "" });
	globalThis.coverage.actor = primaryAdmin;
	const body = await list();
	assert.ok(Array.isArray(body.uncovered), "uncovered is listed");
	assert.deepEqual(byUser(body.uncovered), ALL_ACTIVE);
	tenant.env.OIDC_ISSUER = "";
	assert.equal((await list()).uncovered, null, "no OIDC: nothing to cover");
});

test("F1-8: aviso diário com o offboarding desligado, por job próprio, uma vez por dia", async () => {
	await setup({ OIDC_OFFBOARDING: "" });
	assert.equal(typeof app.offboarding.reportOidcCoverage, "function", "reportOidcCoverage exists");
	const warnings = [];
	const original = console.warn;
	console.warn = (...args) => warnings.push(args.join(" "));
	try {
		const t0 = new Date();
		assert.equal(await app.offboarding.runOidcAccessChecks(tenant.env, t0), null, "the access check run stays off");
		await app.offboarding.reportOidcCoverage(tenant.env, t0);
		const rows = tenant.audit("auth.oidc_uncovered_accounts");
		assert.equal(rows.length, 1);
		assert.deepEqual(JSON.parse(rows[0].metadata), { count: 5, offboardingDisabled: 5 });
		assert.equal(warnings.filter((line) => /offboarding is off/.test(line)).length, 1);
		await app.offboarding.reportOidcCoverage(tenant.env, new Date(t0.getTime() + 60_000));
		await app.offboarding.reportOidcCoverage(tenant.env, new Date(t0.getTime() + 23 * 3_600_000));
		assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 1, "once a day");
		await app.offboarding.reportOidcCoverage(tenant.env, new Date(t0.getTime() + 25 * 3_600_000));
		assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 2, "and again the next day");
	} finally {
		console.warn = original;
	}
});

test("F1-8: o job próprio não duplica o aviso quando o offboarding está ligado, nem roda sem OIDC", async () => {
	await setup();
	assert.equal(typeof app.offboarding.reportOidcCoverage, "function", "reportOidcCoverage exists");
	await app.offboarding.reportOidcCoverage(tenant.env, new Date());
	assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 0, "the access check run reports it then");
	await setup({ OIDC_OFFBOARDING: "", OIDC_ISSUER: "" });
	await app.offboarding.reportOidcCoverage(tenant.env, new Date());
	assert.equal(tenant.audit("auth.oidc_uncovered_accounts").length, 0);
});

test("F1-8: o scheduler chama o aviso do offboarding desligado", async () => {
	const { readFileSync } = await import("node:fs");
	const jobs = readFileSync(join(root, "src/lib/scheduled/jobs.ts"), "utf8");
	assert.match(jobs, /reportOidcCoverage\(env, now\)/);
});
