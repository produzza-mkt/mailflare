import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L4 (devops docs/plano-seguranca-rc2.md, M1 and the owner's decision 1).
// - M1: the mass-refusal hold counted only refusals already seen, and checks are staggered, so when the provider lost
//   everyone's tokens the first account checked could be suspended before the others were even asked. A suspension
//   now needs evidence the provider is sane (another monitored account confirmed after this one's first refusal),
//   checking a sample of the others on the spot when there is none; and a corroborated refusal needs a second check.
// - Decision 1: for an account bound to a provider identity, the offboarding state holds for the password too. A
//   suspended account signs in neither way, a deactivation at the provider ends password sessions, and machine
//   credentials (app passwords for IMAP, submission, DAV and JMAP, API keys, MCP keys) are refused. The primary admin
//   follows the same rule when `OIDC_OFFBOARDING_PRIMARY_ADMIN=1`, and stays exempt (break-glass) without it.
// Real offboarding, sessions, password login route, key checks and SQLite; the provider is a stubbed fetch.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>{const r=Response.json(data,init);r.cookies={set(){}};return r}};",
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(env){return env.DB.__db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.hold.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(env){return env.__secret}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true}",
	"@/lib/auth/turnstile": "export async function verifyTurnstileToken(){return true}",
	"@/lib/auth/origin": "export function isSameOriginRequest(){return true} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(){return 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/auth/accounts": "export const ACCOUNTS_COOKIE='ep_accounts'; export async function rememberLogin(){}",
	"@/lib/auth/activity": "export async function recordAuthActivity(){}",
};

const directory = mkdtempSync(join(root, "node_modules", "rc2-offboarding-hold-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { runOidcAccessChecks } from "./src/lib/auth/oidc/offboarding.ts";
			export { bindIdentity, recordProviderSignIn } from "./src/lib/auth/oidc/identities.ts";
			export { BACKCHANNEL_LOGOUT_EVENT } from "./src/lib/auth/oidc/logout-token.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { POST as backchannelLogout } from "./src/app/api/auth/oidc/backchannel-logout/route.ts";
			export { POST as login } from "./src/app/api/auth/login/route.ts";
			export { getUserFromSession } from "./src/lib/auth/session.ts";
			export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
			export { authenticateAppPassword } from "./src/lib/auth/app-passwords.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { authenticateMcpRequest } from "./src/lib/mcp/auth.ts";
			export { revalidateIdentity } from "./src/lib/imap/auth.ts";
			export { generateApiKey, generateAppPassword } from "./src/lib/api-keys.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-offboarding-hold-entry.ts",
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
	plugins: [{ name: "rc2-offboarding-hold-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Simulated provider (Authentik-like: rotating refresh tokens, deactivation deletes them) ----------------------

const HOST = "idp-hold.test";
const ISSUER = `https://${HOST}/application/o/mailflare/`;
const CLIENT_ID = "client-hold";
const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const JWK = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "hold-1", use: "sig" };
const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const nowSeconds = () => Math.floor(Date.now() / 1000);

const provider = {
	users: new Map(),
	tokens: new Map(),
	/** sub -> number of refresh grants seen */
	calls: new Map(),
	/** subs whose refresh grants get no usable answer (a 502) */
	silent: new Set(),
	issue(sub) {
		const token = `rt-${sub}-${Math.random().toString(36).slice(2)}`;
		provider.tokens.set(token, sub);
		return token;
	},
	deactivate(sub) {
		provider.users.set(sub, false);
		for (const [token, owner] of provider.tokens) if (owner === sub) provider.tokens.delete(token);
	},
	reset() {
		provider.users.clear();
		provider.tokens.clear();
		provider.calls.clear();
		provider.silent.clear();
	},
};

async function signLogout(claims) {
	const input = `${enc({ alg: "RS256", kid: JWK.kid, typ: "logout+jwt" })}.${enc({ iss: ISSUER, aud: CLIENT_ID, iat: nowSeconds(), jti: `jti-${Math.random().toString(36).slice(2)}`, events: { [app.BACKCHANNEL_LOGOUT_EVENT]: {} }, ...claims })}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keys.privateKey, new TextEncoder().encode(input)));
	return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

globalThis.fetch = async (input, init = {}) => {
	const url = new URL(String(input));
	if (url.host !== HOST) throw new Error(`unexpected fetch ${url}`);
	if (url.pathname.endsWith("/.well-known/openid-configuration")) {
		return Response.json({ issuer: ISSUER, authorization_endpoint: `https://${HOST}/authorize/`, token_endpoint: `https://${HOST}/token/`, jwks_uri: `https://${HOST}/jwks/`, code_challenge_methods_supported: ["S256"] });
	}
	if (url.pathname === "/jwks/") return Response.json({ keys: [JWK] });
	if (url.pathname === "/token/") {
		const form = new URLSearchParams(String(init.body));
		const token = form.get("refresh_token");
		const sub = provider.tokens.get(token);
		if (sub) provider.calls.set(sub, (provider.calls.get(sub) ?? 0) + 1);
		if (sub && provider.silent.has(sub)) return new Response("<html>bad gateway</html>", { status: 502 });
		if (!sub || provider.users.get(sub) === false) return Response.json({ error: "invalid_grant" }, { status: 400 });
		provider.tokens.delete(token);
		return Response.json({ access_token: "at", token_type: "Bearer", refresh_token: provider.issue(sub) });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- Tenant ---------------------------------------------------------------------------------------------------

const PASSWORD = "correct horse battery staple";
const HASH = bcrypt.hashSync(PASSWORD, 4);
let tenant;

function setup(env = {}) {
	tenant?.sqlite.close();
	provider.reset();
	const { db, sqlite } = sqliteProxy({ schema });
	const insert = sqlite.prepare("INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)");
	insert.run("admin", "admin@a.test", HASH, "Admin", "admin", 1);
	for (const id of ["alice", "bob", "carol", "dave"]) insert.run(id, `${id}@a.test`, HASH, id, "user", 0);
	tenant = {
		sqlite,
		env: {
			DB: { __db: db },
			__secret: "signing-secret-hold",
			APP_URL: "https://mail.a.test",
			OIDC_ISSUER: ISSUER,
			OIDC_CLIENT_ID: CLIENT_ID,
			OIDC_CLIENT_SECRET: "client-secret",
			OIDC_OFFBOARDING: "1",
			OIDC_BACKCHANNEL_LOGOUT: "1",
			...env,
		},
		user: (id) => sqlite.prepare("SELECT * FROM users WHERE id = ?").get(id),
		identity: (id) => sqlite.prepare("SELECT * FROM oidc_identities WHERE user_id = ?").get(id),
		sessions: (id) => sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(id).n,
	};
	globalThis.hold = { env: tenant.env };
	return tenant;
}
after(() => { tenant?.sqlite.close(); delete globalThis.hold; });
beforeEach(() => {
	app.clearOidcProviderCache();
	app.clearApiKeyVerificationCache();
});

async function signInAt(userId, now = new Date()) {
	const sub = `sub-${userId}`;
	provider.users.set(sub, true);
	await app.bindIdentity(tenant.env, userId, ISSUER, sub, now);
	await app.recordProviderSignIn(tenant.env, userId, { refreshToken: provider.issue(sub), refreshExpiresIn: null }, now);
	return sub;
}

async function addKey(userId, kind, scopes) {
	const issued = kind === "app" ? await app.generateAppPassword() : await app.generateApiKey();
	const id = `key-${kind}-${userId}-${Math.random().toString(36).slice(2, 8)}`;
	tenant.sqlite.prepare("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)")
		.run(id, kind, userId, kind, issued.prefix, issued.hash, issued.sha256, JSON.stringify(scopes));
	return { id, secret: issued.fullKey };
}

/** As if the account's last check (and confirmation) had happened at `at`: checks are staggered in real life. */
function checkedAt(userId, at) {
	const seconds = Math.floor(at.getTime() / 1000);
	tenant.sqlite.prepare("UPDATE oidc_identities SET last_checked_at = ?, last_ok_at = ?, check_due_at = NULL WHERE user_id = ?").run(seconds, seconds, userId);
}

const run = (at) => app.runOidcAccessChecks(tenant.env, at);
const minutes = (base, count) => new Date(base.getTime() + count * 60_000);
const passwordLogin = async (email) => {
	const response = await app.login(new Request("https://mail.a.test/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) }));
	return { status: response.status, body: await response.json() };
};
const logout = async (claims) => (await app.backchannelLogout(new Request("https://mail.a.test/api/auth/oidc/backchannel-logout", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: `logout_token=${encodeURIComponent(await signLogout(claims))}` }))).status;

/**
 * alice, bob and carol monitored and confirmed at t0; then bob and carol are confirmed again at t0+10 and t0+12, as
 * staggered checks do, so at t0+15 only alice is due. Grace 0: alice's second refusal comes one run after the first.
 */
async function staggered(env = {}) {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0", ...env });
	for (const id of ["alice", "bob", "carol"]) await signInAt(id);
	const t0 = new Date(Math.floor(Date.now() / 60_000) * 60_000);
	const first = await run(t0);
	assert.equal(first.ok, 3);
	checkedAt("bob", minutes(t0, 10));
	checkedAt("carol", minutes(t0, 12));
	return t0;
}

// ---- M1: the hold needs evidence the provider is sane ------------------------------------------------------------

test("perda em massa com checagens escalonadas: a primeira conta não é suspensa", async () => {
	const t0 = await staggered();
	// The provider lost every token (restored from an old backup, application re-created).
	provider.tokens.clear();
	const t1 = minutes(t0, 15);
	const firstRefusal = await run(t1);
	assert.equal(firstRefusal.checked, 1, "only alice is due");
	assert.equal(tenant.identity("alice").state, "suspect");
	const t2 = minutes(t1, 2);
	const report = await run(t2);
	assert.equal(report.suspended, 0, "the first account checked is not suspended before the others are asked");
	assert.equal(tenant.user("alice").disabled, 0);
	assert.equal(tenant.identity("alice").state, "suspect");
	// The others were asked on the spot, were refused too, and the hold is now armed.
	for (const id of ["bob", "carol"]) assert.equal(tenant.identity(id).state, "suspect", id);
	for (const id of ["alice", "bob", "carol"]) assert.equal(tenant.user(id).disabled, 0, id);
	// Later runs keep everyone in: no account was ever confirmed after the refusals began.
	await run(minutes(t2, 2));
	await run(minutes(t2, 4));
	for (const id of ["alice", "bob", "carol"]) assert.equal(tenant.user(id).disabled, 0, `${id} later`);
});

test("desligamento real de uma conta com as outras ok: suspende", async () => {
	const t0 = await staggered();
	provider.deactivate("sub-alice");
	const t1 = minutes(t0, 15);
	await run(t1);
	assert.equal(tenant.identity("alice").state, "suspect");
	const t2 = minutes(t1, 2);
	const report = await run(t2);
	assert.equal(report.suspended, 1);
	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(tenant.identity("alice").state, "suspended");
	// The evidence came from checking the others on the spot (not due yet by their own schedule): both confirmed.
	for (const id of ["bob", "carol"]) {
		assert.equal(provider.calls.get(`sub-${id}`), 2, `${id} asked on the spot`);
		assert.equal(tenant.identity(id).state, "active", id);
		assert.equal(tenant.user(id).disabled, 0, id);
	}
});

test("evidência já existente (outra conta confirmada depois da primeira recusa) dispensa a amostra", async () => {
	const t0 = await staggered();
	provider.deactivate("sub-alice");
	const t1 = minutes(t0, 15);
	await run(t1);
	// bob happened to be confirmed after alice's first refusal.
	checkedAt("bob", minutes(t1, 1));
	const report = await run(minutes(t1, 2));
	assert.equal(report.suspended, 1);
	assert.equal(provider.calls.get("sub-carol"), 1, "nobody else is asked when the evidence is there");
});

test("amostra sem resposta não é evidência: ninguém é suspenso nessa execução", async () => {
	const t0 = await staggered();
	provider.deactivate("sub-alice");
	const t1 = minutes(t0, 15);
	await run(t1);
	// The provider gives no usable answer for bob and carol.
	provider.silent.add("sub-bob");
	provider.silent.add("sub-carol");
	const report = await run(minutes(t1, 2));
	const asked = ["sub-bob", "sub-carol"].filter((sub) => provider.calls.get(sub) === 2);
	assert.equal(asked.length, 1, "the sample stops at the first attempt without an answer");
	assert.equal(report.suspended, 0);
	assert.equal(tenant.user("alice").disabled, 0);
	assert.equal(tenant.identity("alice").state, "suspect");
});

test("uma conta monitorada só: vale a regra de antes (suspende sem amostra)", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt("alice");
	// The exempt primary admin is bound but not monitored: it is not "another account" (and is never asked).
	await signInAt("admin");
	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-alice");
	await run(minutes(t0, 20));
	const report = await run(minutes(t0, 22));
	assert.equal(report.suspended, 1);
	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(provider.calls.get("sub-admin") ?? 0, 0);
});

test("corroborated com uma recusa só: não suspende; a segunda checagem, logo depois, suspende", async () => {
	setup();
	for (const id of ["alice", "bob", "carol"]) await signInAt(id);
	const sub = "sub-alice";
	const t0 = new Date(Math.floor(Date.now() / 60_000) * 60_000);
	await run(t0);
	provider.deactivate(sub);
	assert.equal(await logout({ sub }), 200);
	const t1 = minutes(t0, 1);
	const first = await run(t1);
	assert.equal(first.refused, 1);
	assert.equal(first.suspended, 0, "one refusal, even right after a logout token, is not enough");
	assert.equal(tenant.user("alice").disabled, 0);
	assert.equal(tenant.identity("alice").state, "suspect");
	// The second check comes at the next run, without waiting for the grace (15 minutes by default).
	const second = await run(minutes(t1, 1));
	assert.equal(second.suspended, 1);
	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(tenant.identity("alice").suspended_reason, "provider_refused_after_logout");
});

// ---- Decision 1: the offboarding state holds for the password too ----------------------------------------------

/** alice and bob bound and monitored (bob is the healthy provider evidence); alice deactivated at the provider and suspended. */
async function suspendAlice() {
	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-alice");
	await run(minutes(t0, 20));
	const report = await run(minutes(t0, 22));
	assert.equal(report.suspended, 1);
	assert.equal(tenant.user("alice").disabled, 1);
	// bob was confirmed by the scheduled check at the same instant as alice's first refusal (stored by the app, not by
	// this test): that is not "after", so he was asked once more on the spot.
	assert.equal(provider.calls.get("sub-bob"), 3);
	return t0;
}

test("conta vinculada e suspensa: login por senha recusado", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt("alice");
	await signInAt("bob");
	assert.equal((await passwordLogin("alice@a.test")).status, 200, "bound and active: the password works");
	await suspendAlice();
	const refused = await passwordLogin("alice@a.test");
	assert.equal(refused.status, 403);
	assert.equal(refused.body.code, "account_disabled");
	assert.equal(tenant.sessions("alice"), 0, "no session was created");
	assert.equal((await passwordLogin("bob@a.test")).status, 200, "the others are untouched");
});

test("desativada no Authentik: sessões de senha caem", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt("alice");
	await signInAt("bob");
	const viaPassword = await passwordLogin("alice@a.test");
	assert.equal(viaPassword.status, 200);
	const token = viaPassword.body.token;
	assert.ok(await app.getUserFromSession(tenant.env, token), "the password session works");
	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-alice");
	await run(minutes(t0, 20));
	await run(minutes(t0, 22));
	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(tenant.sessions("alice"), 0, "every web session is deleted, the password ones included");
	assert.equal(await app.getUserFromSession(tenant.env, token), null);
});

test("credencial de máquina recusada: senha de app (IMAP, submission, DAV, JMAP), API key e MCP, mesmo com o cache quente", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt("alice");
	await signInAt("bob");
	const appPassword = await addKey("alice", "app", ["imap", "submission", "jmap", "dav"]);
	const api = await addKey("alice", "legacy", ["read"]);
	const mcp = await addKey("alice", "mcp", ["mcp:read"]);
	const mcpRequest = () => new Request("https://mail.a.test/mcp", { headers: { Authorization: `Bearer ${mcp.secret}` } });
	const protocols = ["imap", "submission", "caldav", "carddav", "jmap"];
	const open = { userId: "alice", keyId: appPassword.id, auth: {} };
	// Before: everything works, and the verification cache is warm.
	for (const protocol of protocols) assert.ok(await app.authenticateAppPassword(tenant.env, { secret: appPassword.secret, protocol, clientIp: null }), protocol);
	assert.ok(await app.authenticateApiKeyValue(tenant.env, api.secret));
	assert.ok(await app.authenticateMcpRequest(tenant.env, mcpRequest()));
	assert.ok(await app.revalidateIdentity(tenant.env, open, "imap"));

	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-alice");
	await run(minutes(t0, 20));
	await run(minutes(t0, 22));
	assert.equal(tenant.user("alice").disabled, 1);

	for (const protocol of protocols) assert.equal(await app.authenticateAppPassword(tenant.env, { secret: appPassword.secret, protocol, clientIp: null }), null, protocol);
	assert.equal(await app.authenticateApiKeyValue(tenant.env, api.secret), null, "API key");
	assert.equal(await app.authenticateMcpRequest(tenant.env, mcpRequest()), null, "MCP key");
	assert.equal(await app.revalidateIdentity(tenant.env, open, "imap"), null, "open IMAP session");
	assert.equal(await app.revalidateIdentity(tenant.env, open, "submission"), null, "open submission session");
});

test("admin primário sem a exceção (padrão): isento, mantém a senha", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt("admin");
	await signInAt("bob");
	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-admin");
	await run(minutes(t0, 20));
	await run(minutes(t0, 22));
	assert.equal(provider.calls.get("sub-admin") ?? 0, 0, "never checked");
	assert.equal(tenant.user("admin").disabled, 0);
	assert.equal((await passwordLogin("admin@a.test")).status, 200, "break-glass: the password still works");
});

test("admin primário com OIDC_OFFBOARDING_PRIMARY_ADMIN=1: suspenso como os outros, senha e credenciais recusadas", async () => {
	setup({ OIDC_REVOCATION_GRACE_MINUTES: "0", OIDC_OFFBOARDING_PRIMARY_ADMIN: "1" });
	await signInAt("admin");
	await signInAt("bob");
	const viaPassword = await passwordLogin("admin@a.test");
	assert.equal(viaPassword.status, 200);
	const api = await addKey("admin", "legacy", ["read"]);
	assert.ok(await app.authenticateApiKeyValue(tenant.env, api.secret));
	const t0 = new Date();
	await run(t0);
	provider.deactivate("sub-admin");
	await run(minutes(t0, 20));
	const report = await run(minutes(t0, 22));
	assert.equal(report.suspended, 1);
	assert.equal(tenant.user("admin").disabled, 1);
	assert.equal(tenant.sessions("admin"), 0);
	assert.equal(await app.getUserFromSession(tenant.env, viaPassword.body.token), null);
	const refused = await passwordLogin("admin@a.test");
	assert.equal(refused.status, 403);
	assert.equal(refused.body.code, "account_disabled");
	assert.equal(await app.authenticateApiKeyValue(tenant.env, api.secret), null);
});
