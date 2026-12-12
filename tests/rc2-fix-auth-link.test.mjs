import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { installSqlite } from "./helpers/fixtures.mjs";

// Fork, rc2 lot F1 (devops docs/plano-seguranca-rc2.md, revisão adversarial R1), items 1, 3 and 4:
// 1. An unbound account without a password (passkeys only) is not bound by email on its first SSO, whatever its
//    second-factor settings or OIDC_TRUST_MFA: it gets `link_required`, like an admin without a password, and the
//    primary admin pre-binds it. Auto-provisioning (a new account) is unchanged.
// 3. The password confirmation (`/api/auth/oidc/link`) checks Turnstile like `/api/auth/login`, before the single-use
//    link token is spent.
// 4. The mobile device route does not exchange a login challenge that belongs to a pending provider sign-in: a device
//    key is out of reach of the back-channel logout.
// Same harness as rc2-oidc-link.test.mjs: real callback, handover, link, device and SQLite; factor checks stubbed.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = ON;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(){return globalThis.link.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.link.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(){return 'installation-secret'}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true} export async function allowDeviceLoginAttempt(){return true}",
	"@/lib/auth/turnstile": "export async function verifyTurnstileToken(env, request, token){globalThis.link.turnstileCalls.push(token);return !globalThis.link.turnstileOn || token === 'good-turnstile'}",
	"@/lib/auth/origin": "export function isSameOriginRequest(r){return r.headers.get('Sec-Fetch-Site')==='same-origin'} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(env, user, code){return code==='123456'?'totp':null}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(env, id){return globalThis.link.passkeys?.[id] ?? 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/auth/webauthn/grants": `
		export class StaleStepUpProofError extends Error {}
		export async function createStepUpGrant(){return 'grant'}
		export async function consumeStepUpGrant(env, input){
			const ok = input.token === 'good-grant' && input.action === globalThis.link.grantAction && input.targetUserId === globalThis.link.grantTarget;
			globalThis.link.grantsSpent.push({ ...input, ok });
			return ok;
		}`,
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/app/api/accounts/create": `
		import { getDb } from "@/db";
		import { users } from "@/db/schema";
		export async function createAccountResponse(env, actor, input){
			const id = "usr_" + input.username;
			await getDb(env).insert(users).values({ id, email: input.username + "@example.com", passwordHash: "x-random", name: input.username, role: "user", createdByUserId: actor.id });
			return Response.json({ account: { id } }, { status: 201 });
		}`,
};

const linkRoute = join(root, "src/app/api/auth/oidc/link/route.ts");
const directory = mkdtempSync(join(root, "node_modules", "rc2-fix-auth-link-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
			export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
			export { POST as handover } from "./src/app/api/auth/oidc/handover/route.ts";
			export { POST as login } from "./src/app/api/auth/login/route.ts";
			export { POST as mfaVerify } from "./src/app/api/auth/mfa/verify/route.ts";
			export { POST as adminOidcAccounts } from "./src/app/api/admin/oidc/accounts/route.ts";
			export { POST as device } from "./src/app/api/auth/device/route.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
			${existsSync(linkRoute)
				? 'export { POST as link } from "./src/app/api/auth/oidc/link/route.ts";'
				: "export async function link(){return new Response(JSON.stringify({error:'no link route'}),{status:404})}"}
		`,
		resolveDir: root,
		sourcefile: "rc2-fix-auth-link-entry.ts",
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
	plugins: [{ name: "rc2-fix-auth-link-mocks", setup(builder) {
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
		const idToken = await signJwt({ iss: ISSUER, sub: provider.sub, aud: CLIENT_ID, exp: nowSeconds() + 300, iat: nowSeconds(), nonce: provider.lastNonce, email: provider.email, email_verified: provider.email_verified, sid: provider.sid });
		return Response.json({ access_token: "at", token_type: "Bearer", id_token: idToken, ...(provider.refresh ? { refresh_token: provider.refresh, refresh_expires_in: 86400 } : {}) });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- State --------------------------------------------------------------------------------------------

const PASSWORD = "correct horse battery staple";
const HASH = bcrypt.hashSync(PASSWORD, 4);
let sqlite;

/** alice: ordinary user with a password and no binding (the case of every imported account). */
function setup({ aliceSecondFactor = false, env = {} } = {}) {
	sqlite?.close();
	provider = asPerson();
	sqlite = installSqlite("link", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret", OIDC_OFFBOARDING: "1", OIDC_BACKCHANNEL_LOGOUT: "1", ...env },
		turnstileOn: false,
		turnstileCalls: [],
		passkeys: {},
		grantsSpent: [],
		grantAction: "admin.oidc_bind",
		grantTarget: null,
	} });
	const statement = sqlite.prepare("INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, require_second_factor, totp_enabled, totp_secret, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)");
	statement.run("admin", "admin@example.com", HASH, "Admin", "admin", 1, 0, 0, null);
	statement.run("alice", "alice@example.com", HASH, "Alice", "user", 0, aliceSecondFactor ? 1 : 0, aliceSecondFactor ? 1 : 0, aliceSecondFactor ? "SECRET" : null);
	// carol: an ordinary user who signs in with passkeys only (no password), second factor required.
	statement.run("carol", "carol@example.com", "!passkey-only", "Carol", "user", 0, 1, 1, "SECRET");
	// paula: a non-primary admin who signs in with passkeys only.
	statement.run("paula", "paula@example.com", "!passkey-only", "Paula", "admin", 0, 0, 0, null);
	// dave: an ordinary user with passkeys only (no password) and no second factor required.
	statement.run("dave", "dave@example.com", "!passkey-only", "Dave", "user", 0, 0, 0, null);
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

// ---- Item 1: an account without a password is not bound by email alone ---------------------------------------

function assertNothingKept(userId) {
	assert.equal(identityOf(userId), undefined, "no binding");
	assert.equal(refreshTokenOf(userId), undefined, "no refresh token");
	assert.equal(sessionsOf(userId), 0, "no session");
	assert.equal(pendingCount(), 0, "nothing pending");
}

test("F1-1: conta comum sem senha e sem vínculo, sem segundo fator exigido: link_required, nada vinculado", async () => {
	setup();
	provider = asPerson({ sub: "idp-dave", email: "dave@example.com", refresh: "rt-dave" });
	globalThis.link.passkeys = { dave: 1 };
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso_error=link_required");
	assertNothingKept("dave");
});

test("F1-1: com OIDC_TRUST_MFA=1, conta sem senha e com segundo fator também recebe link_required", async () => {
	setup({ env: { OIDC_TRUST_MFA: "1" } });
	provider = asPerson({ sub: "idp-carol", email: "carol@example.com", refresh: "rt-carol" });
	globalThis.link.passkeys = { carol: 1 };
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso_error=link_required");
	assertNothingKept("carol");
});

test("F1-1: conta sem senha com segundo fator exigido também não chega ao segundo passo", async () => {
	setup();
	provider = asPerson({ sub: "idp-attacker", email: "carol@example.com", refresh: "rt-attacker" });
	globalThis.link.passkeys = { carol: 1 };
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso_error=link_required");
	assertNothingKept("carol");
});

test("F1-1: admin sem senha continua com admin_link_required", async () => {
	setup();
	provider = asPerson({ sub: "idp-paula", email: "paula@example.com", refresh: "rt-paula" });
	assert.equal((await sso()).headers.get("Location"), "/login?sso_error=admin_link_required");
	assertNothingKept("paula");
});

test("F1-1: depois do pré-vínculo pelo admin primário, a conta sem senha entra por SSO", async () => {
	setup();
	bind("dave", "idp-dave");
	provider = asPerson({ sub: "idp-dave", email: "dave@example.com", refresh: "rt-dave" });
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login/sso");
	assert.equal(await userIdOf((await claim(response)).body.token), "dave");
});

test("F1-1: o auto-provisionamento (conta nova) continua criando e vinculando a conta", async () => {
	setup({ env: { OIDC_AUTO_PROVISION: "1" } });
	provider = asPerson({ sub: "idp-newbie", email: "newbie@example.com", refresh: "rt-newbie" });
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login/sso");
	assert.equal(await userIdOf((await claim(response)).body.token), "usr_newbie");
	assert.equal(identityOf("usr_newbie")?.subject, "idp-newbie");
});

// ---- Item 3: Turnstile on the password confirmation ------------------------------------------------------------

test("F1-3: com Turnstile ligado, a confirmação sem token é recusada e não gasta o link token", async () => {
	setup();
	const { linkToken } = await ssoUntilConfirmation();
	globalThis.link.turnstileOn = true;
	const refused = await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }));
	assert.equal(refused.status, 400);
	assert.ok(globalThis.link.turnstileCalls.length > 0, "Turnstile was asked");
	assert.equal(identityOf("alice"), undefined);
	assert.equal(pendingCount(), 1, "the link token is still there");
	const wrong = await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD, turnstileToken: "bad" }));
	assert.equal(wrong.status, 400);
	assert.equal(pendingCount(), 1);
	const ok = await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD, turnstileToken: "good-turnstile" }));
	assert.equal(ok.status, 200);
	assert.equal(identityOf("alice")?.subject, "idp-alice");
});

test("F1-3: sem Turnstile configurado, a confirmação segue como antes", async () => {
	setup();
	const { linkToken } = await ssoUntilConfirmation();
	assert.equal((await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }))).status, 200);
});

// ---- Item 4: the device route and pending provider sign-ins --------------------------------------------------

const deviceKeysOf = (userId) => sqlite.prepare("SELECT count(*) AS n FROM api_keys WHERE user_id = ? AND kind = 'device'").get(userId).n;

test("F1-4: a rota de dispositivo recusa o desafio de um login SSO pendente", async () => {
	setup({ aliceSecondFactor: true });
	bind("alice", "idp-alice");
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso=mfa");
	const { body } = await claim(response);
	assert.ok(body.challengeToken);
	const device = await app.device(post("/api/auth/device", { challengeToken: body.challengeToken, code: "123456", deviceName: "Phone" }));
	assert.notEqual(device.status, 200);
	assert.equal(deviceKeysOf("alice"), 0, "no device key");
	assert.equal(pendingCount(), 1, "the provider sign-in is still pending, for the web to finish");
	// The web second step still finishes it.
	const verified = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "123456" }));
	assert.equal(verified.status, 200);
});

test("F1-4: o desafio do login por senha do próprio app continua trocando por chave de dispositivo", async () => {
	setup({ aliceSecondFactor: true });
	const first = await (await app.device(post("/api/auth/device", { email: "alice@example.com", password: PASSWORD, deviceName: "Phone" }))).json();
	assert.equal(first.mfaRequired, true);
	const device = await app.device(post("/api/auth/device", { challengeToken: first.challengeToken, code: "123456", deviceName: "Phone" }));
	assert.equal(device.status, 200);
	assert.equal(deviceKeysOf("alice"), 1);
});
