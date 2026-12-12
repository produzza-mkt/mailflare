import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sqliteProxy } from "./helpers/fixtures.mjs";

// Fork: offboarding through the OpenID Connect provider (docs/sso-oidc.md, "Offboarding"): provider access checks by
// refresh grant, suspension and reinstatement, back-channel logout, and what a suspension ends. Providers are simulated
// in-process with a stubbed fetch (discovery, JWKS, token endpoint with rotating refresh tokens). Each "tenant" is its
// own env with its own database and settings, the way a tenant runtime is.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(env){return env.DB.__db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.off.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(env){return env.__secret}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return globalThis.off.seatsFull ? 'full' : null}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/lib/api/auth": "export async function requireSessionUser(env, request){const u=globalThis.off.actor;return u?{user:u,error:null}:{user:null,error:Response.json({error:'Unauthorized'},{status:401})}}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(){return 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const directory = mkdtempSync(join(root, "node_modules", "oidc-offboarding-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { runOidcAccessChecks, applyBackchannelLogout, applyDeferredLogouts, listOidcIdentities, STALE_TOKEN_MS } from "./src/lib/auth/oidc/offboarding.ts";
			export { bindIdentity, saveRefreshToken, readRefreshToken, recordOidcSession, markStepUpPending, finishStepUpSession, abandonStepUpSession, recordProviderSignIn, getIdentity, encryptRefreshToken } from "./src/lib/auth/oidc/identities.ts";
			export { resolveOidcAccount } from "./src/lib/auth/oidc/accounts.ts";
			export { applyProviderSignIn } from "./src/lib/auth/oidc/sign-in.ts";
			export { getOidcConfig } from "./src/lib/auth/oidc/config.ts";
			export { validateLogoutToken, BACKCHANNEL_LOGOUT_EVENT } from "./src/lib/auth/oidc/logout-token.ts";
			export { refreshGrant, clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { POST as backchannelLogout } from "./src/app/api/auth/oidc/backchannel-logout/route.ts";
			export { GET as adminList, POST as adminAction } from "./src/app/api/admin/oidc/accounts/route.ts";
			export { createSession, getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
			export { authenticateApiKeyValue } from "./src/lib/api/key-auth.ts";
			export { clearApiKeyVerificationCache } from "./src/lib/api/find-api-key.ts";
			export { authenticateMcpRequest } from "./src/lib/mcp/auth.ts";
			export { revalidateIdentity } from "./src/lib/imap/auth.ts";
			export { generateApiKey, generateAppPassword } from "./src/lib/api-keys.ts";
		`,
		resolveDir: root,
		sourcefile: "oidc-offboarding-entry.ts",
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
	plugins: [{ name: "oidc-offboarding-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Simulated providers -------------------------------------------------------------------------

const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function makeProvider(host) {
	const keys = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
	const issuer = `https://${host}/application/o/mailflare/`;
	const provider = {
		host,
		issuer,
		clientId: `client-${host}`,
		keys,
		jwk: { ...(await crypto.subtle.exportKey("jwk", keys.publicKey)), kid: `${host}-1`, use: "sig" },
		/** sub -> active */
		users: new Map(),
		/** refresh token -> sub */
		tokens: new Map(),
		/** normal | down | 5xx | garbage | slow | invalid_client | 429 | redirect | no_discovery */
		mode: "normal",
		refreshCalls: 0,
		rotate: true,
		issue(sub) {
			const token = `rt-${host}-${sub}-${Math.random().toString(36).slice(2)}`;
			provider.tokens.set(token, sub);
			return token;
		},
		/** Authentik on deactivation: the user is inactive and all their tokens are deleted. */
		deactivate(sub) {
			provider.users.set(sub, false);
			for (const [token, owner] of provider.tokens) if (owner === sub) provider.tokens.delete(token);
		},
		async sign(claims, header = {}) {
			const input = `${enc({ alg: "RS256", kid: provider.jwk.kid, typ: "logout+jwt", ...header })}.${enc(claims)}`;
			const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, keys.privateKey, new TextEncoder().encode(input)));
			return `${input}.${Buffer.from(signature).toString("base64url")}`;
		},
		logoutClaims(extra = {}) {
			return { iss: issuer, aud: provider.clientId, iat: nowSeconds(), jti: `jti-${Math.random().toString(36).slice(2)}`, events: { [app.BACKCHANNEL_LOGOUT_EVENT]: {} }, ...extra };
		},
	};
	return provider;
}

const providers = new Map();

globalThis.fetch = async (input, init = {}) => {
	const url = new URL(String(input));
	const provider = providers.get(url.host);
	if (!provider) throw new Error(`unexpected fetch ${url}`);
	if (provider.mode === "down") throw new TypeError("fetch failed");
	if (url.pathname.endsWith("/.well-known/openid-configuration")) {
		if (provider.mode === "no_discovery") return new Response("oops", { status: 500 });
		return Response.json({ issuer: provider.issuer, authorization_endpoint: `https://${provider.host}/authorize/`, token_endpoint: `https://${provider.host}/token/`, jwks_uri: `https://${provider.host}/jwks/`, code_challenge_methods_supported: ["S256"] });
	}
	if (url.pathname === "/jwks/") return Response.json({ keys: [provider.jwk] });
	if (url.pathname === "/token/") {
		const form = new URLSearchParams(String(init.body));
		assert.equal(form.get("grant_type"), "refresh_token");
		provider.refreshCalls += 1;
		if (provider.mode === "slow") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
		if (provider.mode === "5xx") return new Response("<html>bad gateway</html>", { status: 502 });
		if (provider.mode === "garbage") return new Response("not json", { status: 200 });
		if (provider.mode === "429") return Response.json({ error: "slow_down" }, { status: 429 });
		if (provider.mode === "redirect") return new Response(null, { status: 302, headers: { Location: "https://elsewhere/" } });
		if (provider.mode === "invalid_client") return Response.json({ error: "invalid_client" }, { status: 401 });
		const token = form.get("refresh_token");
		const sub = provider.tokens.get(token);
		if (!sub || provider.users.get(sub) === false) return Response.json({ error: "invalid_grant", error_description: "Token is invalid, expired, revoked" }, { status: 400 });
		if (!provider.rotate) return Response.json({ access_token: "at", token_type: "Bearer" });
		provider.tokens.delete(token);
		return Response.json({ access_token: "at", token_type: "Bearer", refresh_token: provider.issue(sub) });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- Tenants ------------------------------------------------------------------------------------

const PASSWORD_HASH = "$2a$04$abcdefghijklmnopqrstuuJ7qJ6l3ZpQ0yQ3xQ1m8x9oVb1m4fW2";

function makeTenant(name, provider, env = {}) {
	const { db, sqlite } = sqliteProxy({ schema });
	sqlite.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
		('admin', 'admin@${name}.test', '${PASSWORD_HASH}', 'Admin', 'admin', 1, 1),
		('alice', 'alice@${name}.test', '${PASSWORD_HASH}', 'Alice', 'user', 0, 1),
		('bob', 'bob@${name}.test', '${PASSWORD_HASH}', 'Bob', 'user', 0, 1),
		('carol', 'carol@${name}.test', '${PASSWORD_HASH}', 'Carol', 'user', 0, 1);`);
	const tenant = {
		name,
		sqlite,
		provider,
		env: {
			DB: { __db: db },
			__secret: `signing-secret-${name}`,
			APP_URL: `https://mail.${name}.test`,
			OIDC_ISSUER: provider?.issuer,
			OIDC_CLIENT_ID: provider?.clientId,
			OIDC_CLIENT_SECRET: "client-secret",
			OIDC_OFFBOARDING: "1",
			OIDC_BACKCHANNEL_LOGOUT: "1",
			...env,
		},
		user: (id) => sqlite.prepare("SELECT * FROM users WHERE id = ?").get(id),
		identity: (id) => sqlite.prepare("SELECT * FROM oidc_identities WHERE user_id = ?").get(id),
		audit: (action) => sqlite.prepare("SELECT * FROM audit_logs WHERE action = ? ORDER BY created_at").all(action),
		sessions: (id) => sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(id).n,
	};
	return tenant;
}

/** A user who signed in through the provider: bound to `sub`, with a live refresh token. */
async function signInAt(tenant, userId, sub = `sub-${userId}`, now = new Date()) {
	const { provider, env } = tenant;
	provider.users.set(sub, true);
	await app.bindIdentity(env, userId, provider.issuer, sub, now);
	await app.recordProviderSignIn(env, userId, { refreshToken: provider.issue(sub), refreshExpiresIn: null }, now);
	return sub;
}

async function addKey(tenant, userId, kind, scopes) {
	const issued = kind === "app" ? await app.generateAppPassword() : await app.generateApiKey();
	const id = `key-${kind}-${userId}-${Math.random().toString(36).slice(2, 8)}`;
	tenant.sqlite.prepare("INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, key_sha256, scopes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)")
		.run(id, kind, userId, kind, issued.prefix, issued.hash, issued.sha256, JSON.stringify(scopes));
	return { id, secret: issued.fullKey };
}

const run = (tenant, at) => app.runOidcAccessChecks(tenant.env, at);
const minutes = (base, count) => new Date(base.getTime() + count * 60_000);

beforeEach(() => {
	app.clearOidcProviderCache();
	app.clearApiKeyVerificationCache();
	providers.clear();
	globalThis.off = { env: null, seatsFull: false, actor: null };
});

async function setup(env = {}) {
	const provider = await makeProvider("idp-a.test");
	providers.set(provider.host, provider);
	const tenant = makeTenant("a", provider, env);
	globalThis.off.env = tenant.env;
	return tenant;
}

// ---- Settings ------------------------------------------------------------------------------------

test("offboarding is off by default; switching it on asks for offline_access and has safe defaults", async () => {
	const base = { OIDC_ISSUER: "https://idp.test/", OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", APP_URL: "https://mail.test" };
	const off = app.getOidcConfig(base);
	assert.equal(off.offboarding.enabled, false);
	assert.equal(off.backchannelLogout, false);
	assert.doesNotMatch(off.scopes, /offline_access/);
	const on = app.getOidcConfig({ ...base, OIDC_OFFBOARDING: "1" });
	assert.equal(on.scopes, "openid email profile offline_access");
	assert.deepEqual(on.offboarding, { enabled: true, checkIntervalMinutes: 15, graceMinutes: 15, maxPerHour: 5, autoReinstate: true, includePrimaryAdmin: false });
	const odd = app.getOidcConfig({ ...base, OIDC_OFFBOARDING: "1", OIDC_ACCESS_CHECK_MINUTES: "1", OIDC_REVOCATION_GRACE_MINUTES: "lots", OIDC_OFFBOARDING_AUTO_REINSTATE: "off" });
	assert.equal(odd.offboarding.checkIntervalMinutes, 5, "clamped to the minimum");
	assert.equal(odd.offboarding.graceMinutes, 15, "unreadable means the default");
	assert.equal(odd.offboarding.autoReinstate, false);
});

test("nothing runs (no provider call, no query) unless OIDC and offboarding are both on", async () => {
	const tenant = await setup({ OIDC_OFFBOARDING: "" });
	await signInAt(tenant, "alice");
	assert.equal(await run(tenant, new Date()), null);
	assert.equal(await app.runOidcAccessChecks({ ...tenant.env, OIDC_ISSUER: "" }, new Date()), null);
	assert.equal(tenant.provider.refreshCalls, 0);
});

// ---- Refresh outcomes ------------------------------------------------------------------------------

test("refreshGrant: only HTTP 400 invalid_grant is a refusal; client errors and everything else are not", async () => {
	const tenant = await setup();
	const metadata = { issuer: tenant.provider.issuer, authorization_endpoint: "x", token_endpoint: `https://${tenant.provider.host}/token/`, jwks_uri: "x" };
	const config = { clientId: "c", clientSecret: "s" };
	tenant.provider.users.set("s1", true);
	const good = tenant.provider.issue("s1");
	const ok = await app.refreshGrant(config, metadata, good);
	assert.equal(ok.kind, "ok");
	assert.ok(ok.refreshToken && ok.refreshToken !== good, "rotated");
	assert.deepEqual(await app.refreshGrant(config, metadata, "unknown-token"), { kind: "revoked" });
	const expectations = { "5xx": "unknown", garbage: "unknown", slow: "unknown", 429: "unknown", redirect: "unknown", down: "unknown", invalid_client: "misconfigured" };
	for (const [mode, kind] of Object.entries(expectations)) {
		tenant.provider.mode = mode;
		assert.equal((await app.refreshGrant(config, metadata, ok.refreshToken)).kind, kind, mode);
	}
});

// ---- Revocation ends every credential --------------------------------------------------------------

test("deactivation at the provider suspends the account after the grace, and ends every credential type", async () => {
	const tenant = await setup();
	const { env } = tenant;
	const sub = await signInAt(tenant, "alice");
	const sessionToken = await app.createSession(env, "alice");
	const imap = await addKey(tenant, "alice", "app", ["imap", "submission", "jmap", "dav"]);
	const api = await addKey(tenant, "alice", "legacy", ["read"]);
	const mcp = await addKey(tenant, "alice", "mcp", ["mcp:read"]);
	const mcpRequest = () => new Request("https://mail.a.test/mcp", { headers: { Authorization: `Bearer ${mcp.secret}` } });
	const imapIdentity = { userId: "alice", keyId: imap.id, auth: {} };

	// Before: everything works.
	assert.ok(await app.getUserFromSession(env, sessionToken));
	for (const scope of ["imap", "submission", "jmap", "dav"]) assert.ok(await app.authenticateApiKeyValue(env, imap.secret, { kind: "app", scope }), scope);
	assert.ok(await app.authenticateApiKeyValue(env, api.secret));
	assert.ok(await app.authenticateMcpRequest(env, mcpRequest()));
	assert.ok(await app.revalidateIdentity(env, imapIdentity, "imap"));

	const t0 = new Date();
	const first = await run(tenant, t0);
	assert.equal(first.ok, 1, "a live account passes and its token rotates");
	tenant.provider.deactivate(sub);
	const t1 = minutes(t0, 20);
	const refused = await run(tenant, t1);
	assert.equal(refused.refused, 1);
	assert.equal(refused.suspended, 0, "one refusal is not enough");
	assert.equal(tenant.identity("alice").state, "suspect");
	assert.equal(tenant.user("alice").disabled, 0);
	// Not due again before the grace ends.
	assert.equal((await run(tenant, minutes(t1, 5))).checked, 0);
	const confirmed = await run(tenant, minutes(t1, 16));
	assert.equal(confirmed.suspended, 1);

	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(tenant.identity("alice").state, "suspended");
	assert.equal(tenant.identity("alice").suspended_reason, "provider_refused");
	assert.equal(tenant.sessions("alice"), 0, "web sessions deleted");
	assert.equal(await app.getUserFromSession(env, sessionToken).then((user) => user?.disabled ? null : user), null);
	for (const scope of ["imap", "submission", "jmap", "dav"]) assert.equal(await app.authenticateApiKeyValue(env, imap.secret, { kind: "app", scope }), null, scope);
	assert.equal(await app.authenticateApiKeyValue(env, api.secret), null, "API key");
	assert.equal(await app.authenticateMcpRequest(env, mcpRequest()), null, "MCP key");
	assert.equal(await app.revalidateIdentity(env, imapIdentity, "imap"), null, "open IMAP sessions end at their next revalidation");
	assert.equal(await app.revalidateIdentity(env, imapIdentity, "submission"), null, "open submission sessions too");
	// Reversible: keys and the binding are kept, nothing else is deleted.
	assert.equal(tenant.sqlite.prepare("SELECT count(*) AS n FROM api_keys WHERE user_id = 'alice'").get().n, 3);
	const [audit] = tenant.audit("auth.oidc_suspended");
	assert.equal(audit.target_user_id, "alice");
	assert.equal(JSON.parse(audit.metadata).reason, "provider_refused");
	// The others are untouched.
	assert.equal(tenant.user("bob").disabled, 0);
});

test("a logout token followed by two refusals suspends a run later, without waiting for the grace", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const t0 = new Date();
	await run(tenant, t0);
	tenant.provider.deactivate(sub);
	const response = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub }))));
	assert.equal(response.status, 200);
	assert.ok(tenant.identity("alice").check_due_at, "the check is moved forward");
	// rc2 M1: a corroborated refusal still needs a second check; it comes at the next run, not after the grace.
	const first = await run(tenant, minutes(t0, 1));
	assert.equal(first.suspended, 0);
	assert.equal(tenant.identity("alice").state, "suspect");
	const report = await run(tenant, minutes(t0, 2));
	assert.equal(report.suspended, 1);
	assert.equal(tenant.identity("alice").suspended_reason, "provider_refused_after_logout");
});

test("a logout token alone (ordinary sign-out at the provider) ends sessions but never suspends", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const token = await app.createSession(tenant.env, "alice");
	await app.recordOidcSession(tenant.env, "alice", token, "provider-session-1");
	const other = await app.createSession(tenant.env, "alice");
	await app.recordOidcSession(tenant.env, "alice", other, "provider-session-2");
	const passkeySession = await app.createSession(tenant.env, "alice");
	const response = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub, sid: "provider-session-1" }))));
	assert.equal(response.status, 200);
	assert.equal(await app.getUserFromSession(tenant.env, token), null, "the session of that provider session ends");
	assert.ok(await app.getUserFromSession(tenant.env, other), "another provider session stays");
	assert.ok(await app.getUserFromSession(tenant.env, passkeySession), "a session not made by the provider stays");
	const report = await run(tenant, new Date());
	assert.equal(report.ok, 1);
	assert.equal(tenant.user("alice").disabled, 0);
	// Without a sid, every provider-made session of the account ends.
	await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub }))));
	assert.equal(await app.getUserFromSession(tenant.env, other), null);
	assert.ok(await app.getUserFromSession(tenant.env, passkeySession));
});

// ---- Step-up and back-channel logout ----------------------------------------------------------------------

/** A provider session with a web session; `hold` marks a step-up pending, as the step-up route does. */
async function providerSession(tenant, userId, sid, { hold = false, at = new Date() } = {}) {
	const token = await app.createSession(tenant.env, userId);
	await app.recordOidcSession(tenant.env, userId, token, sid);
	const hash = await app.hashSessionToken(token);
	if (hold) await app.markStepUpPending(tenant.env, hash, at);
	return { token, hash };
}

const oidcSession = (tenant, hash) => tenant.sqlite.prepare("SELECT o.* FROM oidc_sessions o JOIN sessions s ON s.id = o.session_id WHERE s.token_hash = ?").get(hash);
const logout = async (tenant, claims) => (await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims(claims))))).status;

test("a logout by sid during a pending step-up keeps the session and holds the logout back", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const { token, hash } = await providerSession(tenant, "alice", "old-sid", { hold: true });
	assert.ok(oidcSession(tenant, hash).step_up_until, "the step-up window is recorded");
	assert.equal(await logout(tenant, { sub, sid: "old-sid" }), 200);
	assert.ok(await app.getUserFromSession(tenant.env, token), "the session doing the step-up survives");
	assert.ok(oidcSession(tenant, hash).logout_deferred_at, "the logout is held back");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_deferred").length, 1);
	assert.equal(tenant.audit("auth.oidc_backchannel_logout").length, 0, "no logout happened");
	assert.equal(tenant.identity("alice").logout_at, null, "the access check is not moved for a logout that did not happen");
	// Without a sub in the token it is held back just the same.
	assert.equal(await logout(tenant, { sid: "old-sid" }), 200);
	assert.ok(await app.getUserFromSession(tenant.env, token));
});

test("starting another step-up applies a held-back logout instead of clearing or extending it", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const { token, hash } = await providerSession(tenant, "alice", "old-sid", { hold: true });
	// Without a held-back logout, a new step-up just renews the window.
	assert.equal(await app.markStepUpPending(tenant.env, hash), true);
	assert.ok(await app.getUserFromSession(tenant.env, token));
	await logout(tenant, { sub, sid: "old-sid" });
	assert.ok(oidcSession(tenant, hash).logout_deferred_at);
	assert.equal(await app.markStepUpPending(tenant.env, hash), false, "the new step-up is refused");
	assert.equal(await app.getUserFromSession(tenant.env, token), null, "the held-back logout is applied");
});

test("a finished step-up re-binds the session to the new sid; a later logout of that sid ends it", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const { token, hash } = await providerSession(tenant, "alice", "old-sid", { hold: true });
	await logout(tenant, { sub, sid: "old-sid" });
	await app.finishStepUpSession(tenant.env, hash, "new-sid");
	const row = oidcSession(tenant, hash);
	assert.equal(row.sid, "new-sid");
	assert.equal(row.step_up_until, null);
	assert.equal(row.logout_deferred_at, null);
	assert.ok(await app.getUserFromSession(tenant.env, token));
	// A late logout token for the old sid no longer finds the session.
	await logout(tenant, { sid: "old-sid" });
	assert.ok(await app.getUserFromSession(tenant.env, token));
	await logout(tenant, { sub, sid: "new-sid" });
	assert.equal(await app.getUserFromSession(tenant.env, token), null, "a real logout of the new provider session ends it");
});

test("a step-up that fails applies a held-back logout, and without one only ends the hold", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const held = await providerSession(tenant, "alice", "sid-held", { hold: true });
	await logout(tenant, { sub, sid: "sid-held" });
	assert.equal(await app.abandonStepUpSession(tenant.env, held.hash), true);
	assert.equal(await app.getUserFromSession(tenant.env, held.token), null, "the held logout applies");
	const clean = await providerSession(tenant, "alice", "sid-clean", { hold: true });
	assert.equal(await app.abandonStepUpSession(tenant.env, clean.hash), false);
	assert.ok(await app.getUserFromSession(tenant.env, clean.token));
	assert.equal(oidcSession(tenant, clean.hash).step_up_until, null);
	// With the hold over, a logout of that sid is immediate again.
	await logout(tenant, { sub, sid: "sid-clean" });
	assert.equal(await app.getUserFromSession(tenant.env, clean.token), null);
});

test("a held-back logout applies at the next scheduled run once the step-up window has passed", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const base = new Date();
	const { token } = await providerSession(tenant, "alice", "old-sid", { hold: true, at: base });
	await logout(tenant, { sub, sid: "old-sid" });
	assert.equal(await app.applyDeferredLogouts(tenant.env, minutes(base, 5)), 0, "inside the window nothing happens");
	assert.ok(await app.getUserFromSession(tenant.env, token));
	assert.equal(await app.applyDeferredLogouts(tenant.env, minutes(base, 11)), 1);
	assert.equal(await app.getUserFromSession(tenant.env, token), null);
	assert.equal(tenant.audit("auth.oidc_backchannel_logout").length, 1);
	assert.ok(tenant.identity("alice").logout_at, "the normal logout bookkeeping runs");
});

test("a pending step-up whose window passed with nothing held back is left alone by the scheduled run", async () => {
	const tenant = await setup();
	await signInAt(tenant, "alice");
	const base = new Date();
	const idle = await providerSession(tenant, "alice", "idle-sid", { hold: true, at: base });
	assert.equal(await app.applyDeferredLogouts(tenant.env, minutes(base, 30)), 0);
	assert.ok(await app.getUserFromSession(tenant.env, idle.token));
});

test("a window that has passed no longer holds a logout back", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const { token } = await providerSession(tenant, "alice", "old-sid", { hold: true, at: new Date(Date.now() - 11 * 60_000) });
	await logout(tenant, { sub, sid: "old-sid" });
	assert.equal(await app.getUserFromSession(tenant.env, token), null);
});

test("a logout by sub alone during a pending step-up ends the session at once", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const { token } = await providerSession(tenant, "alice", "old-sid", { hold: true });
	await logout(tenant, { sub });
	assert.equal(await app.getUserFromSession(tenant.env, token), null, "a sub-wide logout is the user leaving everywhere");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_deferred").length, 0);
});

test("a logout by the sid of another session ends it normally while one session has a step-up pending", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const stepping = await providerSession(tenant, "alice", "sid-1", { hold: true });
	const other = await providerSession(tenant, "alice", "sid-2");
	await logout(tenant, { sub, sid: "sid-2" });
	assert.equal(await app.getUserFromSession(tenant.env, other.token), null);
	assert.ok(await app.getUserFromSession(tenant.env, stepping.token), "the session in step-up stays");
	assert.equal(oidcSession(tenant, stepping.hash).logout_deferred_at, null, "nothing was held for it");
});

test("a logout whose sub is not the account of the session is not held back", async () => {
	const tenant = await setup();
	await signInAt(tenant, "alice");
	const bobSub = await signInAt(tenant, "bob");
	const { token } = await providerSession(tenant, "alice", "old-sid", { hold: true });
	await logout(tenant, { sub: bobSub, sid: "old-sid" });
	assert.ok(await app.getUserFromSession(tenant.env, token), "sid and sub name different accounts: nothing matches");
	assert.equal(tenant.audit("auth.oidc_backchannel_logout_deferred").length, 0);
});

// ---- Unknown is not revoked ------------------------------------------------------------------------

test("provider down, slow, 5xx, 429, garbage, redirects, discovery failure and client errors never suspend", async () => {
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt(tenant, "alice");
	let at = new Date();
	for (const mode of ["down", "slow", "5xx", "429", "garbage", "redirect", "no_discovery", "invalid_client"]) {
		tenant.provider.mode = mode;
		app.clearOidcProviderCache();
		for (let index = 0; index < 3; index += 1) {
			at = minutes(at, 30);
			const report = await run(tenant, at);
			assert.equal(report.suspended, 0, mode);
			assert.equal(report.refused, 0, mode);
		}
		assert.equal(tenant.user("alice").disabled, 0, mode);
		assert.notEqual(tenant.identity("alice").state, "suspended", mode);
	}
	tenant.provider.mode = "normal";
	app.clearOidcProviderCache();
	at = minutes(at, 30);
	// The token was never consumed by those failures here, so the provider still accepts it.
	assert.equal((await run(tenant, at)).ok, 1);
	assert.equal(tenant.identity("alice").state, "active");
});

test("several unanswered attempts in a row end the run instead of hammering the provider", async () => {
	const tenant = await setup();
	for (const id of ["alice", "bob", "carol"]) await signInAt(tenant, id);
	tenant.sqlite.exec("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('dave', 'dave@a.test', 'x', 'Dave', 'user', 1), ('erin', 'erin@a.test', 'x', 'Erin', 'user', 1)");
	for (const id of ["dave", "erin"]) await signInAt(tenant, id);
	tenant.provider.mode = "5xx";
	const report = await run(tenant, new Date());
	assert.equal(report.checked, 3);
	assert.equal(report.stopped, "provider_unavailable");
});

test("a refusal right after an unanswered attempt is ambiguous: it waits 24 hours, and a sign-in clears it", async () => {
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "15" });
	const sub = await signInAt(tenant, "alice");
	const t0 = new Date();
	tenant.provider.mode = "slow";
	await run(tenant, t0);
	assert.ok(tenant.identity("alice").indeterminate_at);
	// Our lost request rotated the token away at the provider (Authentik then answers invalid_grant).
	tenant.provider.mode = "normal";
	for (const [token, owner] of tenant.provider.tokens) if (owner === sub) tenant.provider.tokens.delete(token);
	await run(tenant, minutes(t0, 6));
	assert.equal(tenant.identity("alice").suspect_ambiguous, 1);
	assert.equal((await run(tenant, minutes(t0, 30))).suspended, 0, "the normal grace is not enough");
	assert.equal(tenant.user("alice").disabled, 0);
	// The person signs in again: fresh token, refusal forgotten.
	await app.recordProviderSignIn(tenant.env, "alice", { refreshToken: tenant.provider.issue(sub), refreshExpiresIn: null }, minutes(t0, 60));
	assert.equal(tenant.identity("alice").state, "active");
	assert.equal((await run(tenant, minutes(t0, 80))).ok, 1);
});

test("an ambiguous refusal that lasts 24 hours does suspend", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const t0 = new Date();
	tenant.provider.mode = "slow";
	await run(tenant, t0);
	tenant.provider.mode = "normal";
	tenant.provider.deactivate(sub);
	await run(tenant, minutes(t0, 6));
	assert.equal((await run(tenant, minutes(t0, 6 + 24 * 60 + 1))).suspended, 1);
});

test("a token that may have lapsed on its own (expired, or unused for a week) is not a revocation", async () => {
	const tenant = await setup();
	const sub = await signInAt(tenant, "alice");
	const t0 = new Date();
	tenant.provider.tokens.clear();
	const report = await run(tenant, new Date(t0.getTime() + app.STALE_TOKEN_MS + 60_000));
	assert.equal(report.lapsed, 1);
	assert.equal(tenant.identity("alice").state, "unmonitored");
	assert.equal(tenant.user("alice").disabled, 0);
	assert.equal(tenant.audit("auth.oidc_monitoring_lapsed").length, 1);
	// Expired per the provider's own refresh_expires_in.
	await app.bindIdentity(tenant.env, "bob", tenant.provider.issuer, "sub-bob", t0);
	await app.recordProviderSignIn(tenant.env, "bob", { refreshToken: tenant.provider.issue("sub-bob"), refreshExpiresIn: 60 }, t0);
	tenant.provider.users.set("sub-bob", true);
	tenant.provider.tokens.clear();
	await run(tenant, minutes(t0, 20));
	assert.equal(tenant.identity("bob").state, "unmonitored");
	assert.equal(tenant.user("bob").disabled, 0);
	void sub;
});

test("many refusals at once look like a provider problem: suspensions are held and recorded", async () => {
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	for (const id of ["alice", "bob", "carol"]) await signInAt(tenant, id);
	const t0 = new Date();
	// The provider lost every token (restored from an old backup, application re-created).
	tenant.provider.tokens.clear();
	await run(tenant, t0);
	const report = await run(tenant, minutes(t0, 2));
	assert.equal(report.suspended, 0);
	assert.equal(report.held, 3);
	for (const id of ["alice", "bob", "carol"]) assert.equal(tenant.user(id).disabled, 0, id);
	assert.equal(tenant.audit("auth.oidc_suspension_held").length, 1);
	await run(tenant, minutes(t0, 4));
	assert.equal(tenant.audit("auth.oidc_suspension_held").length, 1, "recorded once an hour, not every run");
});

test("one offboarding among several monitored accounts is not held", async () => {
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	for (const id of ["alice", "bob", "carol"]) await signInAt(tenant, id);
	tenant.provider.deactivate("sub-alice");
	const t0 = new Date();
	await run(tenant, t0);
	const report = await run(tenant, minutes(t0, 2));
	assert.equal(report.suspended, 1);
	assert.equal(tenant.user("alice").disabled, 1);
	assert.equal(tenant.user("bob").disabled, 0);
});

// ---- Who is affected -------------------------------------------------------------------------------

test("the primary admin and accounts that never used the provider are not affected", async () => {
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt(tenant, "admin", "sub-admin");
	tenant.provider.deactivate("sub-admin");
	const t0 = new Date();
	await run(tenant, t0);
	await run(tenant, minutes(t0, 2));
	assert.equal(tenant.provider.refreshCalls, 0, "the primary admin is not even checked");
	assert.equal(tenant.user("admin").disabled, 0);
	assert.equal(tenant.identity("bob"), undefined, "never signed in through the provider: no binding, never checked");
	// Unless explicitly configured.
	tenant.env.OIDC_OFFBOARDING_PRIMARY_ADMIN = "1";
	tenant.env.OIDC_OFFBOARDING_MAX_PER_HOUR = "5";
	await run(tenant, minutes(t0, 4));
	await run(tenant, minutes(t0, 6));
	assert.equal(tenant.user("admin").disabled, 1);
});

test("an account without a refresh token is unmonitored, never suspended", async () => {
	const tenant = await setup();
	await app.bindIdentity(tenant.env, "alice", tenant.provider.issuer, "sub-alice");
	await app.recordProviderSignIn(tenant.env, "alice", { refreshToken: null, refreshExpiresIn: null });
	assert.equal(tenant.identity("alice").state, "unmonitored");
	await run(tenant, new Date());
	assert.equal(tenant.provider.refreshCalls, 0);
	assert.equal(tenant.user("alice").disabled, 0);
});

// ---- sub binding -------------------------------------------------------------------------------------

const claims = (tenant, sub, email) => ({ iss: tenant.provider.issuer, sub, aud: tenant.provider.clientId, exp: nowSeconds() + 60, iat: nowSeconds(), email, email_verified: true });
const signInOf = (tenant, sub) => ({ issuer: tenant.provider.issuer, subject: sub, sid: null, refreshToken: null, refreshExpiresIn: null });

test("the first provider sign-in binds iss + sub; a different sub with the same email is refused; a rename keeps working", async () => {
	const tenant = await setup();
	const config = app.getOidcConfig(tenant.env);
	const first = await app.resolveOidcAccount(tenant.env, config, claims(tenant, "sub-1", "alice@a.test"));
	assert.equal(first.ok && first.user.id, "alice");
	// rc2 L3: resolving only decides. alice has a password, so the sign-in asks for it first (`confirm`), and the binding
	// is written once the sign-in is complete (applyProviderSignIn).
	assert.equal(first.confirm, true);
	assert.equal(tenant.identity("alice"), undefined);
	assert.deepEqual(await app.applyProviderSignIn(tenant.env, config, "alice", signInOf(tenant, "sub-1")), { ok: true });
	assert.equal(tenant.identity("alice").subject, "sub-1");
	const intruder = await app.resolveOidcAccount(tenant.env, config, claims(tenant, "sub-2", "alice@a.test"));
	assert.deepEqual(intruder, { ok: false, code: "wrong_account" });
	const renamed = await app.resolveOidcAccount(tenant.env, config, claims(tenant, "sub-1", "alice.smith@a.test"));
	assert.equal(renamed.ok && renamed.user.id, "alice", "found by sub, not by the new email");
	// Another issuer asserting the same address is another identity.
	const otherIssuer = await app.resolveOidcAccount(tenant.env, config, { ...claims(tenant, "sub-1", "alice@a.test"), iss: "https://other.test/" });
	assert.deepEqual(otherIssuer, { ok: false, code: "wrong_account" });
	// One sub cannot be bound to a second account.
	assert.equal(await app.bindIdentity(tenant.env, "bob", tenant.provider.issuer, "sub-1"), false);
});

// ---- Reinstatement --------------------------------------------------------------------------------

async function suspended(tenant, id = "alice") {
	const sub = await signInAt(tenant, id);
	tenant.provider.deactivate(sub);
	const t0 = new Date(Date.now() - 60 * 60_000);
	await run(tenant, t0);
	await run(tenant, minutes(t0, 16));
	assert.equal(tenant.user(id).disabled, 1);
	return sub;
}

test("a person reactivated at the provider who signs in again is reinstated (with a free seat)", async () => {
	const tenant = await setup();
	const sub = await suspended(tenant);
	tenant.provider.users.set(sub, true);
	const config = app.getOidcConfig(tenant.env);
	// rc2 B3: resolving only decides that this sign-in may reinstate; the reinstatement (and its seat check) happens once
	// the sign-in is complete, second factor included (applyProviderSignIn).
	const back = await app.resolveOidcAccount(tenant.env, config, claims(tenant, sub, "alice@a.test"));
	assert.equal(back.ok && back.user.id, "alice");
	assert.equal(tenant.user("alice").disabled, 1, "not before the sign-in is complete");
	globalThis.off.seatsFull = true;
	assert.deepEqual(await app.applyProviderSignIn(tenant.env, config, "alice", signInOf(tenant, sub)), { ok: false, code: "account_disabled" });
	assert.equal(tenant.user("alice").disabled, 1);
	globalThis.off.seatsFull = false;
	assert.deepEqual(await app.applyProviderSignIn(tenant.env, config, "alice", { ...signInOf(tenant, sub), refreshToken: tenant.provider.issue(sub) }), { ok: true });
	assert.equal(tenant.user("alice").disabled, 0);
	assert.equal(tenant.identity("alice").state, "active");
	assert.equal(JSON.parse(tenant.audit("auth.oidc_reinstated")[0].metadata).by, "provider_sign_in");
});

test("with OIDC_OFFBOARDING_AUTO_REINSTATE=0, and for accounts an admin disabled, a sign-in does not reinstate", async () => {
	const tenant = await setup({ OIDC_OFFBOARDING_AUTO_REINSTATE: "0" });
	const sub = await suspended(tenant);
	const config = app.getOidcConfig(tenant.env);
	assert.deepEqual(await app.resolveOidcAccount(tenant.env, config, claims(tenant, sub, "alice@a.test")), { ok: false, code: "account_disabled" });
	const other = await setup();
	await signInAt(other, "bob");
	other.sqlite.exec("UPDATE users SET disabled = 1 WHERE id = 'bob'");
	assert.deepEqual(await app.resolveOidcAccount(other.env, app.getOidcConfig(other.env), claims(other, "sub-bob", "bob@a.test")), { ok: false, code: "account_disabled" });
});

test("an admin re-enabling a suspended account ends the suspension; it is unmonitored until the next provider sign-in", async () => {
	const tenant = await setup();
	await suspended(tenant);
	tenant.sqlite.exec("UPDATE users SET disabled = 0 WHERE id = 'alice'");
	await run(tenant, new Date());
	assert.equal(tenant.identity("alice").state, "unmonitored");
	assert.equal(tenant.user("alice").disabled, 0, "not suspended again by its dead token");
	assert.equal(JSON.parse(tenant.audit("auth.oidc_reinstated")[0].metadata).by, "admin");
	assert.equal(await app.readRefreshToken(tenant.env, "alice"), null);
});

test("the admin listing shows each binding and its state; unbinding needs the primary admin", async () => {
	const tenant = await setup();
	await suspended(tenant);
	await signInAt(tenant, "bob");
	globalThis.off.actor = { id: "admin", role: "admin", isPrimaryAdmin: true, canManageUsers: true };
	const listed = await (await app.adminList(new Request("https://mail.a.test/api/admin/oidc/accounts"))).json();
	const alice = listed.accounts.find((row) => row.userId === "alice");
	assert.equal(alice.state, "suspended");
	assert.equal(alice.suspendedReason, "provider_refused");
	assert.equal(listed.accounts.find((row) => row.userId === "bob").monitored, true);
	assert.equal(JSON.stringify(listed).includes("rt-"), false, "never a token");
	const event = listed.events.find((row) => row.action === "auth.oidc_suspended");
	assert.equal(event.targetUserId, "alice", "the audit trail is readable by the tenant's account admins");
	assert.ok(event.targetEmail);
	assert.ok(listed.events.every((row) => row.action.startsWith("auth.oidc_")));
	globalThis.off.actor = { id: "carol", role: "admin", isPrimaryAdmin: false, canManageUsers: true };
	const forbidden = await app.adminAction(new Request("https://mail.a.test/api/admin/oidc/accounts", { method: "POST", headers: { Authorization: "Bearer x" }, body: JSON.stringify({ userId: "bob", action: "unbind" }) }));
	assert.equal(forbidden.status, 403);
	globalThis.off.actor = { id: "admin", role: "admin", isPrimaryAdmin: true, canManageUsers: true };
	const done = await app.adminAction(new Request("https://mail.a.test/api/admin/oidc/accounts", { method: "POST", headers: { Authorization: "Bearer x" }, body: JSON.stringify({ userId: "bob", action: "unbind" }) }));
	assert.equal(done.status, 200);
	assert.equal(tenant.identity("bob"), undefined);
	assert.equal(tenant.audit("auth.oidc_unbound").length, 1);
});

// ---- Back-channel logout validation ----------------------------------------------------------------

function logoutRequest(tenant, token, { type = "application/x-www-form-urlencoded", body } = {}) {
	return new Request(`https://mail.${tenant.name}.test/api/auth/oidc/backchannel-logout`, { method: "POST", headers: { "content-type": type }, body: body ?? `logout_token=${encodeURIComponent(token)}` });
}

test("logout tokens: wrong aud, wrong iss, bad signature, HS256, replay, nonce, missing events, no sub/sid, stale iat are refused", async () => {
	const tenant = await setup();
	const { provider } = tenant;
	const sub = await signInAt(tenant, "alice");
	const session = await app.createSession(tenant.env, "alice");
	await app.recordOidcSession(tenant.env, "alice", session, "sid-1");
	const stranger = await makeProvider("idp-stranger.test");
	const cases = {
		"wrong aud": await provider.sign(provider.logoutClaims({ sub, aud: "someone-else" })),
		"wrong iss": await provider.sign(provider.logoutClaims({ sub, iss: "https://evil.test/" })),
		"bad signature": await stranger.sign({ ...provider.logoutClaims({ sub }) }, { kid: provider.jwk.kid }),
		"has nonce": await provider.sign(provider.logoutClaims({ sub, nonce: "n" })),
		"missing events": await provider.sign({ ...provider.logoutClaims({ sub }), events: undefined }),
		"wrong event": await provider.sign(provider.logoutClaims({ sub, events: { "http://example.com/other": {} } })),
		"neither sub nor sid": await provider.sign(provider.logoutClaims()),
		"too old": await provider.sign(provider.logoutClaims({ sub, iat: nowSeconds() - 3600 })),
		"from the future": await provider.sign(provider.logoutClaims({ sub, iat: nowSeconds() + 3600 })),
		"missing jti": await provider.sign({ ...provider.logoutClaims({ sub }), jti: undefined }),
		HS256: `${enc({ alg: "HS256", typ: "logout+jwt" })}.${enc(provider.logoutClaims({ sub }))}.c2lnbmF0dXJl`,
		"encrypted (JWE)": "a.b.c.d.e",
		"wrong typ": await provider.sign(provider.logoutClaims({ sub }), { typ: "at+jwt" }),
	};
	for (const [name, token] of Object.entries(cases)) {
		const response = await app.backchannelLogout(logoutRequest(tenant, token));
		assert.equal(response.status, 400, name);
		assert.deepEqual(await response.json(), { error: "invalid_request" }, name);
	}
	assert.ok(await app.getUserFromSession(tenant.env, session), "no refused token ended anything");
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, "", { type: "application/json", body: "{}" }))).status, 400);
	// Replay: accepted once.
	const token = await provider.sign(provider.logoutClaims({ sub, sid: "sid-1" }));
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, token))).status, 200);
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, token))).status, 400, "replayed jti");
	assert.equal(await app.getUserFromSession(tenant.env, session), null);
});

test("a valid logout token for nobody here gets the same answer as one for a real account", async () => {
	const tenant = await setup();
	await signInAt(tenant, "alice");
	const known = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub: "sub-alice" }))));
	const unknown = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub: "sub-nobody" }))));
	const sidOnly = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sid: "no-such-session" }))));
	for (const response of [known, unknown, sidOnly]) {
		assert.equal(response.status, 200);
		assert.equal(await response.text(), "");
	}
});

test("the logout endpoint is 404 unless OIDC_BACKCHANNEL_LOGOUT is on, and failed tokens spend a per-address budget", async () => {
	const tenant = await setup({ OIDC_BACKCHANNEL_LOGOUT: "" });
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, "x"))).status, 404);
	tenant.env.OIDC_BACKCHANNEL_LOGOUT = "1";
	let spent = 0;
	tenant.env.LOGIN_RATE_LIMIT = { limit: async () => ({ success: ++spent <= 2 }) };
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, "bad"))).status, 400);
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, "bad"))).status, 400);
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, "bad"))).status, 429);
	const valid = await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub: "s" }))));
	assert.equal(valid.status, 200, "valid tokens never spend the budget");
	assert.equal(spent, 3);
	// A provider that cannot be reached is not the token's fault: 503, so it retries.
	tenant.provider.mode = "down";
	app.clearOidcProviderCache();
	assert.equal((await app.backchannelLogout(logoutRequest(tenant, await tenant.provider.sign(tenant.provider.logoutClaims({ sub: "s" }))))).status, 503);
});

// ---- Tenants ------------------------------------------------------------------------------------

test("two tenants with different providers do not affect each other", async () => {
	const providerA = await makeProvider("idp-a.test");
	const providerB = await makeProvider("idp-b.test");
	providers.set(providerA.host, providerA);
	providers.set(providerB.host, providerB);
	const a = makeTenant("a", providerA, { OIDC_REVOCATION_GRACE_MINUTES: "0" });
	const b = makeTenant("b", providerB, { OIDC_REVOCATION_GRACE_MINUTES: "0" });
	// The same account id and the same sub at both providers.
	await signInAt(a, "alice", "sub-shared");
	await signInAt(b, "alice", "sub-shared");
	const sessionB = await app.createSession(b.env, "alice");
	await app.recordOidcSession(b.env, "alice", sessionB, "sid-shared");
	providerA.deactivate("sub-shared");
	const t0 = new Date();
	await run(a, t0);
	await run(b, t0);
	await run(a, minutes(t0, 2));
	await run(b, minutes(t0, 2));
	assert.equal(a.user("alice").disabled, 1);
	assert.equal(b.user("alice").disabled, 0);
	assert.equal(b.identity("alice").state, "active");
	// A's logout token posted to B's host is refused there (wrong issuer for B), and ends nothing.
	globalThis.off.env = b.env;
	const crossed = await app.backchannelLogout(logoutRequest(b, await providerA.sign(providerA.logoutClaims({ sub: "sub-shared", sid: "sid-shared" }))));
	assert.equal(crossed.status, 400);
	assert.ok(await app.getUserFromSession(b.env, sessionB));
	// Each tenant's refresh tokens are sealed with its own key and its own account id.
	const sealed = await app.encryptRefreshToken(a.env, "alice", "secret-token");
	b.sqlite.prepare("UPDATE oidc_refresh_tokens SET token = ? WHERE user_id = 'alice'").run(sealed);
	assert.equal(await app.readRefreshToken(b.env, "alice"), null, "another tenant's ciphertext does not open");
	// A tenant without offboarding runs nothing.
	const c = makeTenant("c", providerB, { OIDC_OFFBOARDING: "0" });
	await signInAt(c, "alice", "sub-c");
	assert.equal(await run(c, t0), null);
});

test("tenancy off: the same checks run on a single install's env", async () => {
	// A single-tenant install is one env like these, without any tenant context; nothing in the feature needs one.
	const tenant = await setup({ OIDC_REVOCATION_GRACE_MINUTES: "0" });
	await signInAt(tenant, "alice");
	await signInAt(tenant, "bob");
	tenant.provider.deactivate("sub-alice");
	const t0 = new Date();
	await run(tenant, t0);
	assert.equal((await run(tenant, minutes(t0, 2))).suspended, 1);
	const stored = tenant.sqlite.prepare("SELECT token FROM oidc_refresh_tokens WHERE user_id = 'bob'").get().token;
	assert.match(stored, /^v1\./);
	assert.equal(stored.includes("rt-"), false, "stored encrypted");
});
