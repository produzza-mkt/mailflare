import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { installSqlite } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L3 (devops docs/plano-seguranca-rc2.md, A1): the bindings that do not rely on the email alone, with
// the real step-up grants: an account with an open session binds itself through a provider step-up (only once the
// step-up's own rules passed), and the primary admin pre-binds an account with an `admin.oidc_bind` grant for it.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = ON;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(){return globalThis.link.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.link.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(){return 'installation-secret'}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true}",
	"@/lib/auth/turnstile": "export async function verifyTurnstileToken(){return true}",
	"@/lib/auth/origin": "export function isSameOriginRequest(r){return r.headers.get('Sec-Fetch-Site')==='same-origin'} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(env, user, code){return code==='123456'?'totp':null}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(env, id){return globalThis.link.passkeys?.[id] ?? 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const linkRoute = join(root, "src/app/api/auth/oidc/link/route.ts");
const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-link-stepup-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
			export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
			export { POST as handover } from "./src/app/api/auth/oidc/handover/route.ts";
			export { POST as login } from "./src/app/api/auth/login/route.ts";
			export { POST as mfaVerify } from "./src/app/api/auth/mfa/verify/route.ts";
			export { POST as passwordStepUp } from "./src/app/api/auth/step-up/route.ts";
			export { POST as oidcStepUp } from "./src/app/api/auth/oidc/step-up/route.ts";
			export { POST as adminOidcAccounts } from "./src/app/api/admin/oidc/accounts/route.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
			${existsSync(linkRoute)
				? 'export { POST as link } from "./src/app/api/auth/oidc/link/route.ts";'
				: "export async function link(){return new Response(JSON.stringify({error:'no link route'}),{status:404})}"}
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-link-stepup-entry.ts",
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
	plugins: [{ name: "rc2-oidc-link-stepup-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Provider ---------------------------------------------------------------------------------------

const ISSUER = "https://idp.test/application/o/mailflare/";
const CLIENT_ID = "mailflare-client";
const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const JWK = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa-1", use: "sig" };
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function signJwt(claims, typ = "JWT") {
	const input = `${enc({ alg: "RS256", kid: "rsa-1", typ })}.${enc(claims)}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsa.privateKey, new TextEncoder().encode(input)));
	return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

/** Who the provider says signed in, for the next code exchange. */
let provider;
const asPerson = (overrides = {}) => ({ sub: "idp-alice", email: "alice@example.com", email_verified: true, sid: "prov-sid-1", refresh: "rt-alice", lastNonce: null, ...overrides });

globalThis.fetch = async (input) => {
	const url = String(input);
	if (url === `${ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`) {
		return Response.json({ issuer: ISSUER, authorization_endpoint: "https://idp.test/application/o/authorize/", token_endpoint: "https://idp.test/application/o/token/", jwks_uri: `${ISSUER}jwks/`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic"] });
	}
	if (url === `${ISSUER}jwks/`) return Response.json({ keys: [JWK] });
	if (url === "https://idp.test/application/o/token/") {
		const idToken = await signJwt({ iss: ISSUER, sub: provider.sub, aud: CLIENT_ID, exp: nowSeconds() + 300, iat: nowSeconds(), nonce: provider.lastNonce, auth_time: nowSeconds(), email: provider.email, email_verified: provider.email_verified, sid: provider.sid });
		return Response.json({ access_token: "at", token_type: "Bearer", id_token: idToken, ...(provider.refresh ? { refresh_token: provider.refresh, refresh_expires_in: 86400 } : {}) });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- State --------------------------------------------------------------------------------------------

const PASSWORD = "correct horse battery staple";
const HASH = bcrypt.hashSync(PASSWORD, 4);
let sqlite;

/** alice: ordinary user with a password and no binding (the case of every imported account). */
function setup({ aliceSecondFactor = false } = {}) {
	sqlite?.close();
	provider = asPerson();
	sqlite = installSqlite("link", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret", OIDC_OFFBOARDING: "1", OIDC_BACKCHANNEL_LOGOUT: "1" },
		passkeys: {},
	} });
	const statement = sqlite.prepare("INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, require_second_factor, totp_enabled, totp_secret, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)");
	statement.run("admin", "admin@example.com", HASH, "Admin", "admin", 1, 0, 0, null);
	statement.run("alice", "alice@example.com", HASH, "Alice", "user", 0, aliceSecondFactor ? 1 : 0, aliceSecondFactor ? 1 : 0, aliceSecondFactor ? "SECRET" : null);
	// carol: an ordinary user who signs in with passkeys only (no password), second factor required.
	statement.run("carol", "carol@example.com", "!passkey-only", "Carol", "user", 0, 1, 1, "SECRET");
	// paula: a non-primary admin who signs in with passkeys only.
	statement.run("paula", "paula@example.com", "!passkey-only", "Paula", "admin", 0, 0, 0, null);
	sqlite.exec("INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-1', 'admin', 'example.com', 'zone-1', 'active', 1);");
}
after(() => { sqlite?.close(); delete globalThis.link; });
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

/** A provider sign-in through the real start and callback routes. `error` makes the provider refuse instead. */
async function sso({ error } = {}) {
	const started = await app.start(new Request("https://mail.test/api/auth/oidc/start"));
	const location = new URL(started.headers.get("Location"));
	provider.lastNonce = location.searchParams.get("nonce");
	const query = new URLSearchParams(error ? { error, state: location.searchParams.get("state") } : { code: "good-code", state: location.searchParams.get("state") });
	return app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${query}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow") }) } }));
}
async function claim(callbackResponse) {
	const response = await app.handover(post("/api/auth/oidc/handover", { kind: "login" }, { Cookie: cookieHeader({ "__Host-ep_oidc_result": cookieValue(callbackResponse, "__Host-ep_oidc_result"), ep_session: cookieValue(callbackResponse, "ep_session") }) }));
	return { status: response.status, body: await response.json() };
}
/** SSO up to the password confirmation: the link token the page would get. */
async function ssoUntilConfirmation() {
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso=link", "the sign-in stops to confirm the local account");
	const claimed = await claim(response);
	assert.equal(claimed.status, 200);
	assert.equal(claimed.body.linkRequired, true);
	assert.ok(claimed.body.linkToken);
	return claimed.body;
}

const identityOf = (userId) => sqlite.prepare("SELECT * FROM oidc_identities WHERE user_id = ?").get(userId);
const refreshTokenOf = (userId) => sqlite.prepare("SELECT * FROM oidc_refresh_tokens WHERE user_id = ?").get(userId);
const sessionsOf = (userId) => sqlite.prepare("SELECT count(*) AS n FROM sessions WHERE user_id = ?").get(userId).n;
const pendingCount = () => sqlite.prepare("SELECT count(*) AS n FROM oidc_pending_logins").get().n;
const oidcRowFor = async (token) => sqlite.prepare("SELECT o.* FROM oidc_sessions o JOIN sessions s ON s.id = o.session_id WHERE s.token_hash = ?").get(await app.hashSessionToken(token));
const bind = (userId, subject) => sqlite.prepare("INSERT INTO oidc_identities (user_id, issuer, subject, state, bound_at, suspect_count, suspect_ambiguous, disabled_by_offboarding) VALUES (?, ?, ?, 'active', 1, 0, 0, 0)").run(userId, ISSUER, subject);
const userIdOf = async (token) => (await app.getUserFromSession(globalThis.link.env, token))?.id ?? null;

// ---- Binding through a provider step-up from an open session ------------------------------------------------

const passwordLogin = async (email) => (await (await app.login(post("/api/auth/login", { email, password: PASSWORD }))).json()).token;

/** Provider step-up for `action` from the session `token`, through the real start and callback routes. */
async function providerStepUp(token, action = "app_password.create", between = () => {}) {
	const started = await app.oidcStepUp(post("/api/auth/oidc/step-up", { action, returnTo: "/settings" }, { Authorization: `Bearer ${token}` }));
	assert.equal(started.status, 200);
	const url = new URL((await started.json()).url);
	provider.lastNonce = url.searchParams.get("nonce");
	between();
	const query = new URLSearchParams({ code: "good-code", state: url.searchParams.get("state") });
	return app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${query}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow"), ep_session: token }) } }));
}

test("admin com sessão aberta se vincula pelo step-up", async () => {
	setup();
	provider = asPerson({ sub: "idp-admin", email: "admin@example.com", refresh: "rt-admin" });
	const token = await passwordLogin("admin@example.com");
	const response = await providerStepUp(token);
	assert.equal(response.headers.get("Location"), "/settings?oidc_step_up=app_password.create");
	assert.equal(identityOf("admin")?.subject, "idp-admin", "the open session proves the account: bound");
	// From now on the admin also signs in by SSO, to the same account.
	const sso = await (async () => {
		const started = await app.start(new Request("https://mail.test/api/auth/oidc/start"));
		const location = new URL(started.headers.get("Location"));
		provider.lastNonce = location.searchParams.get("nonce");
		const query = new URLSearchParams({ code: "good-code", state: location.searchParams.get("state") });
		return app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${query}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow") }) } }));
	})();
	assert.equal(sso.headers.get("Location"), "/login/sso");
	assert.equal(await userIdOf(cookieValue(sso, "ep_session")), "admin");
});

test("step-up recusado pela policy não deixa identidade", async () => {
	setup();
	const token = await passwordLogin("alice@example.com");
	// Between the start and the callback the account comes to require an authenticator code that the start did not
	// check: the callback refuses the step-up, and must not have bound the account first.
	const response = await providerStepUp(token, "app_password.create", () => sqlite.exec("UPDATE users SET require_second_factor = 1, totp_enabled = 1, totp_secret = 'SECRET' WHERE id = 'alice'"));
	assert.match(response.headers.get("Location"), /oidc_step_up_error=second_factor_unavailable/);
	assert.equal(identityOf("alice"), undefined);
	assert.equal(refreshTokenOf("alice"), undefined);
});

// ---- Pre-binding with a real admin.oidc_bind grant --------------------------------------------------------------

test("pré-vínculo com grant real: step-up por senha do admin primário para o alvo, e o grant não serve para outro alvo", async () => {
	setup();
	const token = await passwordLogin("admin@example.com");
	const stepUp = async (targetUserId) => {
		const response = await app.passwordStepUp(post("/api/auth/step-up", { action: "admin.oidc_bind", targetUserId, password: PASSWORD }, { Authorization: `Bearer ${token}` }));
		assert.equal(response.status, 200, `step-up for ${targetUserId}`);
		return (await response.json()).stepUpToken;
	};
	const asAdmin = (body) => app.adminOidcAccounts(post("/api/admin/oidc/accounts", body, { Authorization: `Bearer ${token}` }));
	const forPaula = await stepUp("paula");
	assert.equal((await asAdmin({ action: "bind", userId: "alice", subject: "idp-alice", stepUpToken: forPaula })).status, 401, "a grant for paula does not bind alice");
	assert.equal(identityOf("alice"), undefined);
	const again = await stepUp("paula");
	assert.equal((await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", stepUpToken: again })).status, 200);
	assert.equal(identityOf("paula")?.subject, "idp-paula");
	assert.equal(identityOf("paula")?.state, "unmonitored", "no refresh token until paula signs in");
	assert.equal((await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", stepUpToken: again })).status, 409);
});

test("pré-vínculo recusado traz um code de máquina, e a recusa antes do step-up não gasta o grant (rc3-ui)", async () => {
	setup();
	const token = await passwordLogin("admin@example.com");
	const stepUp = async (targetUserId) => (await (await app.passwordStepUp(post("/api/auth/step-up", { action: "admin.oidc_bind", targetUserId, password: PASSWORD }, { Authorization: `Bearer ${token}` }))).json()).stepUpToken;
	const asAdmin = async (body) => {
		const response = await app.adminOidcAccounts(post("/api/admin/oidc/accounts", body, { Authorization: `Bearer ${token}` }));
		return { status: response.status, code: (await response.json()).code };
	};
	bind("carol", "idp-carol");
	const grant = await stepUp("paula");
	assert.deepEqual(await asAdmin({ action: "bind", userId: "ghost", subject: "idp-x", stepUpToken: grant }), { status: 404, code: "account_not_found" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "carol", subject: "idp-x", stepUpToken: grant }), { status: 409, code: "already_linked" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "paula", subject: "idp-carol", stepUpToken: grant }), { status: 409, code: "subject_taken" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "paula", subject: "   ", stepUpToken: grant }), { status: 400, code: "invalid_subject" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", issuer: "https://other.test/", stepUpToken: grant }), { status: 400, code: "invalid_issuer" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula" }), { status: 401, code: "verification_failed" });
	assert.deepEqual(await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", stepUpToken: grant }), { status: 200, code: undefined }, "the refusals kept the grant");
});
