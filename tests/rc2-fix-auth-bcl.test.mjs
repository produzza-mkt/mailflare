import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork, rc2 lot F1 (devops docs/plano-seguranca-rc2.md, revisão adversarial R1), item 5: a back-channel logout with a
// `sid` this installation does not know, for an account with no provider session it can name (none without a `sid`),
// ends nothing. It is audited, but it does not touch the offboarding bookkeeping (`logout_at`, `check_due_at`), so it
// cannot corroborate a later refusal. Same harness as rc2-oidc-bcl.test.mjs.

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

const directory = mkdtempSync(join(root, "node_modules", "rc2-fix-auth-bcl-test-"));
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
		sourcefile: "rc2-fix-auth-bcl-entry.ts",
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
	plugins: [{ name: "rc2-fix-auth-bcl-mocks", setup(builder) {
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

// ---- Item 5 -------------------------------------------------------------------------------------------------

test("F1-5: sid desconhecido sem sessão a derrubar não grava logoutAt nem checkDueAt, só a auditoria", async () => {
	setup();
	const sub = await signInAt("alice");
	const known = await providerSession("alice", "sid-known");
	const password = { token: await app.createSession(tenant.env, "alice") };
	const before = bookkeeping("alice");
	assert.equal(await logout({ sub, sid: "sid-never-seen" }), 200);
	assert.ok(await alive(known), "a session with a known sid stays");
	assert.ok(await alive(password), "a session not made by the provider stays");
	assert.deepEqual(bookkeeping("alice"), before, "nothing fell: logoutAt and checkDueAt are untouched");
	const audits = tenant.audit("auth.oidc_backchannel_logout");
	assert.equal(audits.length, 1, "the logout is still audited");
	assert.equal(JSON.parse(audits[0].metadata).sessions, 0);
});

test("F1-5: conta sem nenhuma sessão: sid desconhecido também não mexe no offboarding", async () => {
	setup();
	const sub = await signInAt("alice");
	const before = bookkeeping("alice");
	assert.equal(await logout({ sub, sid: "sid-never-seen" }), 200);
	assert.deepEqual(bookkeeping("alice"), before);
	assert.equal(tenant.audit("auth.oidc_backchannel_logout").length, 1);
});

test("F1-5: sid desconhecido que derruba sessão sem sid continua gravando logoutAt e checkDueAt", async () => {
	setup();
	const sub = await signInAt("alice");
	const noSid = await providerSession("alice", null);
	assert.equal(await logout({ sub, sid: "sid-never-seen" }), 200);
	assert.equal(await alive(noSid), false);
	const after = bookkeeping("alice");
	assert.ok(after.logoutAt);
	assert.ok(after.checkDueAt);
});
