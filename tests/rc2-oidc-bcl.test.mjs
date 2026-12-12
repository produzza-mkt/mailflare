import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L2 (devops docs/plano-seguranca-rc2.md): back-channel logout against step-up.
// - D-STEPUP-BCL: the logout of the provider session a step-up retired arrives after the step-up callback. It must
//   not end any session of the account, nor touch the offboarding bookkeeping (`logout_at`, `check_due_at`).
// - A token with a `sid` never falls back to the whole account; an unknown `sid` ends only the account's provider
//   sessions without a `sid`. A token without a `sid` keeps the account-wide fallback.
// - M2: a session in step-up is held back, never skipped, on the unknown-`sid` path too.
// - B1: a logout that failed to apply is not lost to the replay guard, and a database error is not a replay.
// - M3 (part): `markStepUpPending` fails closed when a provider session's row could not be marked.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = ON;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(env){return env.DB.__db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.bcl.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(env){return env.__secret}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
};

const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-bcl-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { applyBackchannelLogout, applyDeferredLogouts } from "./src/lib/auth/oidc/offboarding.ts";
			export { bindIdentity, recordOidcSession, markStepUpPending, finishStepUpSession, recordProviderSignIn } from "./src/lib/auth/oidc/identities.ts";
			export { BACKCHANNEL_LOGOUT_EVENT } from "./src/lib/auth/oidc/logout-token.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { POST as backchannelLogout } from "./src/app/api/auth/oidc/backchannel-logout/route.ts";
			export { createSession, getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-bcl-entry.ts",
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
	plugins: [{ name: "rc2-oidc-bcl-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Provider and tenant ---------------------------------------------------------------------------

const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const HOST = "idp-bcl.test";
const ISSUER = `https://${HOST}/application/o/mailflare/`;
const CLIENT_ID = "client-bcl";
const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: "bcl-1", use: "sig" };

globalThis.fetch = async (input) => {
	const url = new URL(String(input));
	if (url.host !== HOST) throw new Error(`unexpected fetch ${url}`);
	if (url.pathname.endsWith("/.well-known/openid-configuration")) {
		return Response.json({ issuer: ISSUER, authorization_endpoint: `https://${HOST}/authorize/`, token_endpoint: `https://${HOST}/token/`, jwks_uri: `https://${HOST}/jwks/`, code_challenge_methods_supported: ["S256"] });
	}
	if (url.pathname === "/jwks/") return Response.json({ keys: [jwk] });
	throw new Error(`unexpected fetch ${url}`);
};

async function signLogout(claims) {
	const full = { iss: ISSUER, aud: CLIENT_ID, iat: Math.floor(Date.now() / 1000), jti: `jti-${Math.random().toString(36).slice(2)}`, events: { [app.BACKCHANNEL_LOGOUT_EVENT]: {} }, ...claims };
	const signingInput = `${enc({ alg: "RS256", kid: jwk.kid, typ: "logout+jwt" })}.${enc(full)}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keys.privateKey, new TextEncoder().encode(signingInput)));
	return `${signingInput}.${Buffer.from(signature).toString("base64url")}`;
}

const PASSWORD_HASH = "$2a$04$abcdefghijklmnopqrstuuJ7qJ6l3ZpQ0yQ3xQ1m8x9oVb1m4fW2";

let tenant;
function setup(env = {}) {
	const { db, sqlite } = sqliteProxy({ schema });
	sqlite.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
		('admin', 'admin@a.test', '${PASSWORD_HASH}', 'Admin', 'admin', 1, 1),
		('alice', 'alice@a.test', '${PASSWORD_HASH}', 'Alice', 'user', 0, 1),
		('bob', 'bob@a.test', '${PASSWORD_HASH}', 'Bob', 'user', 0, 1);`);
	const budget = { spent: 0 };
	tenant = {
		sqlite,
		budget,
		env: {
			DB: { __db: db },
			__secret: "signing-secret-bcl",
			APP_URL: "https://mail.a.test",
			OIDC_ISSUER: ISSUER,
			OIDC_CLIENT_ID: CLIENT_ID,
			OIDC_CLIENT_SECRET: "client-secret",
			OIDC_OFFBOARDING: "1",
			OIDC_BACKCHANNEL_LOGOUT: "1",
			LOGIN_RATE_LIMIT: { limit: async () => { budget.spent += 1; return { success: true }; } },
			...env,
		},
		identity: (id) => sqlite.prepare("SELECT * FROM oidc_identities WHERE user_id = ?").get(id),
		audit: (action) => sqlite.prepare("SELECT * FROM audit_logs WHERE action = ? ORDER BY created_at").all(action),
	};
	globalThis.bcl = { env: tenant.env };
	return tenant;
}

beforeEach(() => app.clearOidcProviderCache());

async function signInAt(userId, sub = `sub-${userId}`) {
	await app.bindIdentity(tenant.env, userId, ISSUER, sub);
	await app.recordProviderSignIn(tenant.env, userId, { refreshToken: `rt-${userId}`, refreshExpiresIn: null });
	return sub;
}

/** A web session the provider signed in, with its `sid` (null for an ID token without one). */
async function providerSession(userId, sid, { hold = false, at = new Date() } = {}) {
	const token = await app.createSession(tenant.env, userId);
	await app.recordOidcSession(tenant.env, userId, token, sid ?? undefined);
	const hash = await app.hashSessionToken(token);
	if (hold) assert.equal(await app.markStepUpPending(tenant.env, hash, at), true);
	return { token, hash };
}

/** A full step-up of `session` from its current provider session to `newSid` (mark, then the callback finishing it). */
async function stepUp(session, newSid) {
	assert.equal(await app.markStepUpPending(tenant.env, session.hash), true);
	await app.finishStepUpSession(tenant.env, session.hash, newSid);
}

const logoutRequest = (token) => new Request("https://mail.a.test/api/auth/oidc/backchannel-logout", {
	method: "POST",
	headers: { "Content-Type": "application/x-www-form-urlencoded" },
	body: new URLSearchParams({ logout_token: token }).toString(),
});
const logout = async (claims) => (await app.backchannelLogout(logoutRequest(await signLogout(claims)))).status;
const alive = async (session) => !!(await app.getUserFromSession(tenant.env, session.token));
const oidcRow = (session) => tenant.sqlite.prepare("SELECT o.* FROM oidc_sessions o JOIN sessions s ON s.id = o.session_id WHERE s.token_hash = ?").get(session.hash);
const bookkeeping = (userId) => { const row = tenant.identity(userId); return { logoutAt: row.logout_at, checkDueAt: row.check_due_at }; };

// ---- D-STEPUP-BCL: the retired sid ------------------------------------------------------------------

test("logout of the old sid after the step-up callback: the session survives and logoutAt/checkDueAt are untouched", async () => {
	setup();
	const sub = await signInAt("alice");
	const earlier = await providerSession("alice", "sid-earlier");
	const session = await providerSession("alice", "sid-old");
	const before = bookkeeping("alice");
	await stepUp(session, "sid-new");
	assert.equal(await logout({ sub, sid: "sid-old" }), 200);
	assert.ok(await alive(session), "the session that did the step-up survives");
	assert.ok(await alive(earlier), "another provider session of the account is not touched either");
	assert.deepEqual(bookkeeping("alice"), before, "no logoutAt, no checkDueAt: nothing would corroborate a false refusal");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout").length, 0, "no logout happened");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_retired_sid").length, 1, "the no-op is audited");
	// The new provider session still ends its web session.
	assert.equal(await logout({ sub, sid: "sid-new" }), 200);
	assert.equal(await alive(session), false);
	assert.ok(await alive(earlier));
});

test("three step-ups in a row with the three logouts late: no session falls", async () => {
	setup();
	const sub = await signInAt("alice");
	const earlier = await providerSession("alice", "sid-earlier");
	const session = await providerSession("alice", "sid-1");
	const before = bookkeeping("alice");
	await stepUp(session, "sid-2");
	await stepUp(session, "sid-3");
	await stepUp(session, "sid-4");
	assert.equal(oidcRow(session).sid, "sid-4");
	for (const sid of ["sid-1", "sid-2", "sid-3"]) assert.equal(await logout({ sub, sid }), 200);
	assert.ok(await alive(session));
	assert.ok(await alive(earlier));
	assert.deepEqual(bookkeeping("alice"), before);
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_retired_sid").length, 3);
});

test("logout of the old sid while another app session still has that sid active: that other session falls", async () => {
	setup();
	const sub = await signInAt("alice");
	const session = await providerSession("alice", "sid-old");
	const twin = await providerSession("alice", "sid-old");
	await stepUp(session, "sid-new");
	assert.equal(await logout({ sub, sid: "sid-old" }), 200);
	assert.equal(await alive(twin), false, "the retired sid does not spare a session still bound to it");
	assert.ok(await alive(session), "the session that moved to the new sid stays");
	assert.ok(tenant.identity("alice").logout_at, "a real logout is booked as usual");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_retired_sid").length, 0);
});

test("a retired sid of another account is not a no-op for this one", async () => {
	setup();
	await signInAt("alice");
	const bobSub = await signInAt("bob");
	const session = await providerSession("alice", "sid-old");
	const bobNoSid = await providerSession("bob", null);
	await stepUp(session, "sid-new");
	assert.equal(await logout({ sub: bobSub, sid: "sid-old" }), 200);
	assert.equal(await alive(bobNoSid), false, "for bob this sid is unknown: his sessions without a sid end");
	assert.ok(tenant.identity("bob").logout_at);
	assert.ok(await alive(session), "alice is not touched");
	assert.equal(tenant.identity("alice").logout_at, null);
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_retired_sid").length, 0);
});

test("a retired sid without sub in the token is a no-op too", async () => {
	setup();
	await signInAt("alice");
	const session = await providerSession("alice", "sid-old");
	const before = bookkeeping("alice");
	await stepUp(session, "sid-new");
	assert.equal(await logout({ sid: "sid-old" }), 200);
	assert.ok(await alive(session));
	assert.deepEqual(bookkeeping("alice"), before);
});

test("a retired sid stops being a no-op once a logout token for it could no longer be accepted", async () => {
	setup();
	const sub = await signInAt("alice");
	const session = await providerSession("alice", "sid-old");
	const noSid = await providerSession("alice", null);
	await stepUp(session, "sid-new");
	const later = new Date(Date.now() + 30 * 60_000);
	await app.applyBackchannelLogout(tenant.env, { iss: ISSUER, sub, sid: "sid-old" }, later);
	assert.equal(await alive(noSid), false, "past the window the sid is unknown: sessions without a sid end");
	assert.ok(await alive(session), "a session with a known sid is never ended by an unknown one");
});

// ---- Unknown sid, no sid ------------------------------------------------------------------------------

test("an unknown sid ends only the account's provider sessions without a sid", async () => {
	setup();
	const sub = await signInAt("alice");
	const noSid = await providerSession("alice", null);
	const known = await providerSession("alice", "sid-known");
	const password = { token: await app.createSession(tenant.env, "alice") };
	assert.equal(await logout({ sub, sid: "sid-never-seen" }), 200);
	assert.equal(await alive(noSid), false);
	assert.ok(await alive(known), "a session with a known sid stays");
	assert.ok(await alive(password), "a session not made by the provider stays");
	const after = bookkeeping("alice");
	assert.ok(after.logoutAt, "logoutAt is kept as before");
	assert.ok(after.checkDueAt, "and the access check is moved forward");
});

test("logout com sid desconhecido + sub: das sessões sem sid, a que está em step-up fica e as outras caem", async () => {
	setup();
	const sub = await signInAt("alice");
	const stepping = await providerSession("alice", null, { hold: true });
	const other = await providerSession("alice", null);
	assert.equal(await logout({ sub, sid: "sid-never-seen" }), 200);
	assert.ok(await alive(stepping), "held back, not skipped and not deleted");
	assert.ok(oidcRow(stepping).logout_deferred_at);
	assert.equal(await alive(other), false);
	// The held logout applies when the step-up lapses.
	assert.equal(await app.applyDeferredLogouts(tenant.env, new Date(Date.now() + 11 * 60_000)), 1);
	assert.equal(await alive(stepping), false);
});

test("a token without sid keeps the account-wide fallback", async () => {
	setup();
	const sub = await signInAt("alice");
	const noSid = await providerSession("alice", null);
	const known = await providerSession("alice", "sid-known");
	const password = { token: await app.createSession(tenant.env, "alice") };
	assert.equal(await logout({ sub }), 200);
	assert.equal(await alive(noSid), false);
	assert.equal(await alive(known), false);
	assert.ok(await alive(password));
	assert.ok(tenant.identity("alice").logout_at);
});

test("logout before the step-up callback: the session is still held back", async () => {
	setup();
	const sub = await signInAt("alice");
	const session = await providerSession("alice", "sid-old", { hold: true });
	assert.equal(await logout({ sub, sid: "sid-old" }), 200);
	assert.ok(await alive(session));
	assert.ok(oidcRow(session).logout_deferred_at);
	await app.finishStepUpSession(tenant.env, session.hash, "sid-new");
	assert.ok(await alive(session));
	// And a second delivery of the same old-sid logout after the callback is a no-op.
	assert.equal(await logout({ sub, sid: "sid-old" }), 200);
	assert.ok(await alive(session));
});

// ---- M3 (part): markStepUpPending fails closed ----------------------------------------------------------

test("markStepUpPending fails closed when a provider session's row was not marked", async () => {
	setup();
	await signInAt("alice");
	const session = await providerSession("alice", "sid-1");
	tenant.sqlite.exec("CREATE TRIGGER rc2_ignore_update BEFORE UPDATE ON oidc_sessions BEGIN SELECT RAISE(IGNORE); END;");
	assert.equal(await app.markStepUpPending(tenant.env, session.hash), false, "the update changed no row: refuse the step-up");
	tenant.sqlite.exec("DROP TRIGGER rc2_ignore_update");
	// A session the provider did not make is not a provider session: nothing to mark, the step-up goes on.
	const password = await app.createSession(tenant.env, "alice");
	assert.equal(await app.markStepUpPending(tenant.env, await app.hashSessionToken(password)), true);
});

// ---- B1: jti and apply ------------------------------------------------------------------------------------

test("falha ao aplicar: a nova tentativa do provedor é aceita", async () => {
	setup();
	const sub = await signInAt("alice");
	const session = await providerSession("alice", "sid-1");
	const token = await signLogout({ sub, sid: "sid-1" });
	tenant.sqlite.exec("CREATE TRIGGER rc2_fail_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
	const failed = await app.backchannelLogout(logoutRequest(token)).catch((error) => error);
	assert.ok(failed instanceof Response, "the route answers instead of throwing");
	assert.equal(failed.status, 503, "a temporary failure, so the provider retries");
	assert.ok(await alive(session));
	tenant.sqlite.exec("DROP TRIGGER rc2_fail_delete");
	const retried = await app.backchannelLogout(logoutRequest(token));
	assert.equal(retried.status, 200, "the jti was not consumed by the failed attempt");
	assert.equal(await alive(session), false);
	assert.equal((await app.backchannelLogout(logoutRequest(token))).status, 400, "a real replay is still refused");
});

test("erro de banco não conta como replay", async () => {
	setup();
	const sub = await signInAt("alice");
	const session = await providerSession("alice", "sid-1");
	const token = await signLogout({ sub, sid: "sid-1" });
	tenant.sqlite.exec("CREATE TRIGGER rc2_fail_jti BEFORE INSERT ON oidc_logout_jtis BEGIN SELECT RAISE(ABORT, 'database is locked'); END;");
	const failed = await app.backchannelLogout(logoutRequest(token));
	assert.equal(failed.status, 503, "not 400 replayed jti");
	assert.equal(tenant.budget.spent, 0, "the failure budget is not spent on our own error");
	assert.ok(await alive(session));
	tenant.sqlite.exec("DROP TRIGGER rc2_fail_jti");
	assert.equal((await app.backchannelLogout(logoutRequest(token))).status, 200);
	assert.equal(await alive(session), false);
	assert.equal((await app.backchannelLogout(logoutRequest(token))).status, 400);
	assert.equal(tenant.budget.spent, 1, "a replay spends it");
});
