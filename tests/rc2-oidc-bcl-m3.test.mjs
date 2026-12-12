import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { installSqlite } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L2, M3 (devops docs/plano-seguranca-rc2.md): a provider sign-in whose account then asks for its own
// second step (TOTP or passkey) must still record the web session as a provider session (`oidc_sessions`, with the
// ID token's `sid`), so a back-channel logout ends it. Real callback, login challenge, completeLogin and sessions; the
// second factor checks themselves are stubbed.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = ON;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(){return globalThis.m3.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.m3.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(){return 'installation-secret'}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true}",
	"@/lib/auth/origin": "export function isSameOriginRequest(r){return r.headers.get('Sec-Fetch-Site')==='same-origin'} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(env, user, code){return code==='123456'?'totp':null}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(env, id){return globalThis.m3.passkeys?.[id] ?? 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/auth/webauthn/challenges": `
		export function readCeremonyBindings(request){return [request.headers.get('X-Test-Binding')]}
		export async function consumeWebAuthnChallenge(){return {userId: globalThis.m3.passkeyUser, challenge: 'c', binding: 'b'}}
		export function removeCeremonyCookie(){}`,
	"@/lib/auth/webauthn/service": "export function isAuthenticationResponseJSON(){return true} export async function verifyPasskeyAuthentication(){return {}}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-bcl-m3-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
			export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
			export { POST as handover } from "./src/app/api/auth/oidc/handover/route.ts";
			export { POST as mfaVerify } from "./src/app/api/auth/mfa/verify/route.ts";
			export { POST as passkeyMfaVerify } from "./src/app/api/auth/passkey/mfa/verify/route.ts";
			export { POST as backchannelLogout } from "./src/app/api/auth/oidc/backchannel-logout/route.ts";
			export { BACKCHANNEL_LOGOUT_EVENT } from "./src/lib/auth/oidc/logout-token.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-bcl-m3-entry.ts",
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
	plugins: [{ name: "rc2-oidc-bcl-m3-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Provider ---------------------------------------------------------------------------------------

const ISSUER = "https://idp.test/application/o/mailflare/";
const CLIENT_ID = "mailflare-client";
const SUB = "idp-user-alice";
const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const JWK = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa-1", use: "sig" };
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function signJwt(claims, typ = "JWT") {
	const input = `${enc({ alg: "RS256", kid: "rsa-1", typ })}.${enc(claims)}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsa.privateKey, new TextEncoder().encode(input)));
	return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

const provider = { lastNonce: null, sid: "prov-sid-1" };
globalThis.fetch = async (input) => {
	const url = String(input);
	if (url === `${ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`) {
		return Response.json({ issuer: ISSUER, authorization_endpoint: "https://idp.test/application/o/authorize/", token_endpoint: "https://idp.test/application/o/token/", jwks_uri: `${ISSUER}jwks/`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic"] });
	}
	if (url === `${ISSUER}jwks/`) return Response.json({ keys: [JWK] });
	if (url === "https://idp.test/application/o/token/") {
		const idToken = await signJwt({ iss: ISSUER, sub: SUB, aud: CLIENT_ID, exp: nowSeconds() + 300, iat: nowSeconds(), nonce: provider.lastNonce, email: "alice@example.com", email_verified: true, sid: provider.sid });
		return Response.json({ access_token: "at", token_type: "Bearer", id_token: idToken });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- State --------------------------------------------------------------------------------------------

let sqlite;
function setup() {
	sqlite?.close();
	sqlite = installSqlite("m3", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret", OIDC_BACKCHANNEL_LOGOUT: "1" },
		passkeys: {},
		passkeyUser: "alice",
	} });
	sqlite.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, require_second_factor, totp_enabled, totp_secret, created_at) VALUES
		('admin', 'admin@example.com', 'x', 'Admin', 'admin', 1, 0, 0, NULL, 1),
		('alice', 'alice@example.com', 'x', 'Alice', 'user', 0, 1, 1, 'SECRET', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-1', 'admin', 'example.com', 'zone-1', 'active', 1);`);
	// alice has no password here, so since rc2 F1 email alone no longer binds her: she is pre-bound, as the operator would.
	sqlite.prepare("INSERT INTO oidc_identities (user_id, issuer, subject, state, bound_at, suspect_count, suspect_ambiguous, disabled_by_offboarding) VALUES ('alice', ?, ?, 'active', 1, 0, 0, 0)").run(ISSUER, SUB);
}
after(() => { sqlite?.close(); delete globalThis.m3; });
beforeEach(() => app.clearOidcProviderCache());

const cookieValue = (response, name) => {
	for (const line of response.headers.getSetCookie()) {
		const [pair] = line.split(";");
		const index = pair.indexOf("=");
		if (pair.slice(0, index) === name) return decodeURIComponent(pair.slice(index + 1));
	}
	return undefined;
};
const cookieHeader = (cookies) => Object.entries(cookies).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
const post = (path, body, headers = {}) => new Request(`https://mail.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers }, body: JSON.stringify(body) });

/** Provider sign-in up to the account's own second step: the challenge token the page would get. */
async function ssoUntilSecondStep() {
	const started = await app.start(new Request("https://mail.test/api/auth/oidc/start"));
	const location = new URL(started.headers.get("Location"));
	provider.lastNonce = location.searchParams.get("nonce");
	const query = new URLSearchParams({ code: "good-code", state: location.searchParams.get("state") });
	const response = await app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${query}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow") }) } }));
	assert.equal(response.headers.get("Location"), "/login?sso=mfa");
	const claimed = await app.handover(post("/api/auth/oidc/handover", { kind: "login" }, { Cookie: cookieHeader({ "__Host-ep_oidc_result": cookieValue(response, "__Host-ep_oidc_result") }) }));
	const body = await claimed.json();
	assert.equal(body.mfaRequired, true);
	return body.challengeToken;
}

const oidcRowFor = async (token) => sqlite.prepare("SELECT o.* FROM oidc_sessions o JOIN sessions s ON s.id = o.session_id WHERE s.token_hash = ?").get(await app.hashSessionToken(token));

async function backchannel(claims) {
	const token = await signJwt({ iss: ISSUER, aud: CLIENT_ID, iat: nowSeconds(), jti: `jti-${Math.random().toString(36).slice(2)}`, events: { [app.BACKCHANNEL_LOGOUT_EVENT]: {} }, ...claims }, "logout+jwt");
	return app.backchannelLogout(new Request("https://mail.test/api/auth/oidc/backchannel-logout", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ logout_token: token }).toString() }));
}

// ---- Tests ------------------------------------------------------------------------------------------------

test("login SSO com TOTP local grava oidc_sessions", async () => {
	setup();
	const challengeToken = await ssoUntilSecondStep();
	const response = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken, code: "123456" }));
	assert.equal(response.status, 200);
	const { token } = await response.json();
	const row = await oidcRowFor(token);
	assert.ok(row, "the session is recorded as a provider session");
	assert.equal(row.user_id, "alice");
	assert.equal(row.sid, "prov-sid-1", "with the sid of the ID token");
});

test("idem com passkey como segundo fator", async () => {
	setup();
	globalThis.m3.passkeys = { alice: 1 };
	const challengeToken = await ssoUntilSecondStep();
	const response = await app.passkeyMfaVerify(post("/api/auth/passkey/mfa/verify", { challengeToken, ceremonyToken: "ceremony-token", response: {} }, { "X-Test-Binding": `b:${challengeToken}` }));
	assert.equal(response.status, 200);
	const { token } = await response.json();
	const row = await oidcRowFor(token);
	assert.ok(row);
	assert.equal(row.sid, "prov-sid-1");
});

test("logout back-channel derruba essa sessão", async () => {
	setup();
	const challengeToken = await ssoUntilSecondStep();
	const { token } = await (await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken, code: "123456" }))).json();
	assert.ok(await app.getUserFromSession(globalThis.m3.env, token));
	assert.equal((await backchannel({ sub: SUB, sid: "prov-sid-1" })).status, 200);
	assert.equal(await app.getUserFromSession(globalThis.m3.env, token), null);
});

test("a password sign-in with the same second step is not recorded as a provider session", async () => {
	setup();
	// A challenge the callback did not issue (what the password route creates).
	const challengeToken = "mfa_password_challenge_1";
	sqlite.prepare("INSERT INTO login_challenges (id, user_id, token_hash, expires_at, created_at) VALUES ('lc-1', 'alice', ?, ?, 1)").run(await app.hashSessionToken(challengeToken), nowSeconds() + 300);
	const response = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken, code: "123456" }));
	assert.equal(response.status, 200);
	const { token } = await response.json();
	assert.ok(await app.getUserFromSession(globalThis.m3.env, token));
	assert.equal(await oidcRowFor(token), undefined);
});

test("a session the second step cannot record as a provider session is refused and deleted (fail closed)", async () => {
	setup();
	const challengeToken = await ssoUntilSecondStep();
	sqlite.exec("CREATE TRIGGER rc2_fail_oidc_session BEFORE INSERT ON oidc_sessions BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END;");
	const response = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken, code: "123456" }));
	assert.equal(response.status, 503);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = 'alice'").get().n, 0, "the session was deleted");
	sqlite.exec("DROP TRIGGER rc2_fail_oidc_session");
});
