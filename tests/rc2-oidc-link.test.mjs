import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import bcrypt from "bcryptjs";
import { build } from "esbuild";
import { installSqlite } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L3 (devops docs/plano-seguranca-rc2.md, A1 and B3, with the owner's decision 1): a person signs in
// with the local password or with SSO, and both reach the same account, bound to the provider identity (`iss`+`sub`).
// - The first provider sign-in of an existing account that has a password does not bind by email alone: it asks for
//   the local password (proof of possession) and binds only when the whole sign-in, second factor included, is done.
// - An admin is never bound by email alone.
// - Binding, storing the refresh token and lifting an offboarding suspension happen only after the second factor (B3).
// Real callback, handover, login, second step, sessions and SQLite; the factor checks are stubbed.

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
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const linkRoute = join(root, "src/app/api/auth/oidc/link/route.ts");
const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-link-test-"));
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
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
			export { getUserFromSession, hashSessionToken } from "./src/lib/auth/session.ts";
			${existsSync(linkRoute)
				? 'export { POST as link } from "./src/app/api/auth/oidc/link/route.ts";'
				: "export async function link(){return new Response(JSON.stringify({error:'no link route'}),{status:404})}"}
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-link-entry.ts",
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
	plugins: [{ name: "rc2-oidc-link-mocks", setup(builder) {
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
function setup({ aliceSecondFactor = false } = {}) {
	sqlite?.close();
	provider = asPerson();
	sqlite = installSqlite("link", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret", OIDC_OFFBOARDING: "1", OIDC_BACKCHANNEL_LOGOUT: "1" },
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

// ---- Decision 1: proof of possession on the first binding ------------------------------------------------

test("conta com senha que recebe login SSO pela primeira vez pede confirmação de posse", async () => {
	setup();
	await ssoUntilConfirmation();
	assert.equal(identityOf("alice"), undefined, "nothing is bound before the confirmation");
	assert.equal(refreshTokenOf("alice"), undefined, "and no refresh token is kept");
	assert.equal(sessionsOf("alice"), 0, "and no session exists");
});

test("a senha local certa confirma: vincula, guarda o refresh token e entra como sessão do provedor", async () => {
	setup();
	const { linkToken } = await ssoUntilConfirmation();
	const response = await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }));
	assert.equal(response.status, 200);
	const { token } = await response.json();
	assert.equal(await userIdOf(token), "alice");
	assert.equal(identityOf("alice")?.subject, "idp-alice");
	assert.ok(refreshTokenOf("alice"), "the refresh token of the sign-in is stored now");
	assert.equal((await oidcRowFor(token))?.sid, "prov-sid-1", "the session is a provider session, for back-channel logout");
	assert.equal(pendingCount(), 0);
});

test("a senha errada não vincula e a pendência não serve para outra tentativa", async () => {
	setup();
	const { linkToken } = await ssoUntilConfirmation();
	assert.equal((await app.link(post("/api/auth/oidc/link", { linkToken, password: "wrong" }))).status, 401);
	assert.equal(identityOf("alice"), undefined);
	assert.equal((await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }))).status, 401, "one guess per provider sign-in");
	assert.equal(identityOf("alice"), undefined);
	assert.equal(refreshTokenOf("alice"), undefined);
	assert.equal(sessionsOf("alice"), 0);
});

test("confirmação com 2FA: vincula só depois do segundo fator", async () => {
	setup({ aliceSecondFactor: true });
	const { linkToken } = await ssoUntilConfirmation();
	const confirmed = await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }));
	assert.equal(confirmed.status, 200);
	const body = await confirmed.json();
	assert.equal(body.mfaRequired, true);
	assert.equal(identityOf("alice"), undefined, "the password alone does not bind");
	assert.equal(refreshTokenOf("alice"), undefined);
	assert.equal((await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "000000" }))).status, 401);
	assert.equal(identityOf("alice"), undefined);
	const verified = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "123456" }));
	assert.equal(verified.status, 200);
	const { token } = await verified.json();
	assert.equal(await userIdOf(token), "alice");
	assert.equal(identityOf("alice")?.subject, "idp-alice");
	assert.ok(refreshTokenOf("alice"));
	assert.equal((await oidcRowFor(token))?.sid, "prov-sid-1");
});

test("the link token is not a login challenge: the second-step route cannot skip the password", async () => {
	setup({ aliceSecondFactor: true });
	const { linkToken } = await ssoUntilConfirmation();
	assert.notEqual((await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: linkToken, code: "123456" }))).status, 200);
	assert.equal(identityOf("alice"), undefined);
	assert.equal(sessionsOf("alice"), 0);
});

test("e-mail não verificado não vincula", async () => {
	setup();
	provider.email_verified = false;
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso_error=email_unverified");
	assert.equal(identityOf("alice"), undefined);
	assert.equal(refreshTokenOf("alice"), undefined);
	assert.equal(pendingCount(), 0, "and no confirmation is offered");
	provider.email_verified = "true";
	assert.equal((await sso()).headers.get("Location"), "/login?sso_error=email_unverified", "only the boolean true counts");
	assert.equal(pendingCount(), 0);
});

test("fora do grupo não vincula: o provedor recusa (policy binding) e nada fica guardado", async () => {
	// The group restriction is the Authentik policy binding on the application (plan A1 (d), config lot C1): a person
	// outside the group is refused at the provider, which sends the browser back with `error=access_denied`.
	setup();
	const response = await sso({ error: "access_denied" });
	assert.match(response.headers.get("Location"), /^\/login\?sso_error=/);
	assert.equal(identityOf("alice"), undefined);
	assert.equal(refreshTokenOf("alice"), undefined);
	assert.equal(pendingCount(), 0);
	assert.equal(sessionsOf("alice"), 0);
});

test("depois de vinculada, senha e SSO entram na mesma conta", async () => {
	setup();
	const { linkToken } = await ssoUntilConfirmation();
	const linked = await (await app.link(post("/api/auth/oidc/link", { linkToken, password: PASSWORD }))).json();
	assert.equal(await userIdOf(linked.token), "alice");
	// SSO again: no confirmation any more, straight to a session of the same account.
	provider = asPerson({ sid: "prov-sid-2", refresh: "rt-alice-2" });
	const again = await sso();
	assert.equal(again.headers.get("Location"), "/login/sso");
	const ssoClaim = await claim(again);
	assert.equal(await userIdOf(ssoClaim.body.token), "alice");
	// Password: the same account.
	const password = await app.login(post("/api/auth/login", { email: "alice@example.com", password: PASSWORD }));
	assert.equal(password.status, 200);
	assert.equal(await userIdOf((await password.json()).token), "alice");
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM oidc_identities").get().n, 1, "one account, one identity");
});

// ---- A1: admins and the attacker who owns an address at the provider ----------------------------------------

test("admin sem vínculo não entra só por e-mail", async () => {
	setup();
	provider = asPerson({ sub: "idp-admin", email: "admin@example.com", refresh: "rt-admin" });
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso=link", "the primary admin with a password confirms it");
	assert.equal(identityOf("admin"), undefined);
	assert.equal(sessionsOf("admin"), 0);
	// An admin without a password has nothing to confirm with: refused, to be pre-bound by the operator.
	provider = asPerson({ sub: "idp-paula", email: "paula@example.com", refresh: "rt-paula" });
	const paula = await sso();
	assert.equal(paula.headers.get("Location"), "/login?sso_error=admin_link_required");
	assert.equal(identityOf("paula"), undefined);
	assert.equal(refreshTokenOf("paula"), undefined);
	assert.equal(pendingCount(), 1, "only the admin's confirmation is pending");
});

test("atacante com e-mail da vítima e 2FA pendente não deixa sub vinculado nem refresh token", async () => {
	// Victim with a password and a second factor: the attacker never gets past the confirmation.
	setup({ aliceSecondFactor: true });
	provider = asPerson({ sub: "idp-attacker", refresh: "rt-attacker" });
	await ssoUntilConfirmation();
	assert.equal(identityOf("alice"), undefined);
	assert.equal(refreshTokenOf("alice"), undefined);
	// Victim without a password (passkeys only) and a second factor: refused at once (rc2 F1, link_required).
	provider = asPerson({ sub: "idp-attacker", email: "carol@example.com", refresh: "rt-attacker" });
	globalThis.link.passkeys = { carol: 1 };
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso_error=link_required");
	assert.equal(identityOf("carol"), undefined, "the attacker's sub is not bound");
	assert.equal(refreshTokenOf("carol"), undefined, "nor is the attacker's refresh token stored");
});

test("SSO da vítima segue funcionando depois da tentativa", async () => {
	setup();
	provider = asPerson({ sub: "idp-carol-attacker", email: "carol@example.com", refresh: "rt-attacker" });
	globalThis.link.passkeys = { carol: 1 };
	assert.equal((await sso()).headers.get("Location"), "/login?sso_error=link_required");
	// rc2 F1: a passwordless account is pre-bound by the primary admin; the attempt left nothing in the way.
	bind("carol", "idp-carol");
	// The real carol now signs in with her own provider account and finishes her second step.
	provider = asPerson({ sub: "idp-carol", email: "carol@example.com", sid: "prov-sid-carol", refresh: "rt-carol" });
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso=mfa", "not wrong_account: the attempt left no binding");
	const { body } = await claim(response);
	const verified = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "123456" }));
	assert.equal(verified.status, 200);
	assert.equal(identityOf("carol")?.subject, "idp-carol");
});

test("pré-vínculo do operador permite o login", async () => {
	setup();
	// The primary admin's own session (password sign-in).
	const adminLogin = await (await app.login(post("/api/auth/login", { email: "admin@example.com", password: PASSWORD }))).json();
	const asAdmin = (body) => app.adminOidcAccounts(post("/api/admin/oidc/accounts", body, { Authorization: `Bearer ${adminLogin.token}` }));
	globalThis.link.grantTarget = "paula";
	assert.equal((await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula" })).status, 401, "a step-up is required");
	assert.equal((await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", issuer: "https://other.test/", stepUpToken: "good-grant" })).status, 400, "only the configured issuer");
	assert.equal(identityOf("paula"), undefined);
	const bound = await asAdmin({ action: "bind", userId: "paula", subject: "idp-paula", stepUpToken: "good-grant" });
	assert.equal(bound.status, 200);
	assert.equal(identityOf("paula")?.subject, "idp-paula");
	assert.equal(identityOf("paula")?.issuer, ISSUER);
	assert.ok(sqlite.prepare("SELECT 1 FROM audit_logs WHERE action = 'auth.oidc_bound' AND target_user_id = 'paula'").get(), "audited");
	// A bound account is not re-bound by the operator.
	assert.equal((await asAdmin({ action: "bind", userId: "paula", subject: "idp-other", stepUpToken: "good-grant" })).status, 409);
	// paula now signs in by SSO.
	provider = asPerson({ sub: "idp-paula", email: "paula@example.com", refresh: "rt-paula" });
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login/sso");
	assert.equal(await userIdOf((await claim(response)).body.token), "paula");
	assert.ok(refreshTokenOf("paula"));
});

test("pré-vínculo: só o admin primário", async () => {
	setup();
	sqlite.exec("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE id = 'admin'), is_primary_admin = 0 WHERE id = 'paula'");
	const paulaLogin = await (await app.login(post("/api/auth/login", { email: "paula@example.com", password: PASSWORD }))).json();
	globalThis.link.grantTarget = "alice";
	const response = await app.adminOidcAccounts(post("/api/admin/oidc/accounts", { action: "bind", userId: "alice", subject: "idp-alice", stepUpToken: "good-grant" }, { Authorization: `Bearer ${paulaLogin.token}` }));
	assert.equal(response.status, 403);
	assert.equal(identityOf("alice"), undefined);
});

// ---- B3: reinstatement only after the second factor -------------------------------------------------------

function suspendAlice() {
	bind("alice", "idp-alice");
	sqlite.exec("UPDATE users SET disabled = 1 WHERE id = 'alice'; UPDATE oidc_identities SET state = 'suspended', suspended_at = 1, suspended_reason = 'revoked', disabled_by_offboarding = 1 WHERE user_id = 'alice';");
}

test("conta suspensa com 2FA pendente segue desabilitada", async () => {
	setup({ aliceSecondFactor: true });
	suspendAlice();
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login?sso=mfa");
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'alice'").get().disabled, 1, "still disabled before the second factor");
	assert.equal(identityOf("alice").state, "suspended");
	assert.equal(refreshTokenOf("alice"), undefined, "no refresh token before the second factor");
	const { body } = await claim(response);
	assert.equal((await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "000000" }))).status, 401);
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'alice'").get().disabled, 1, "a wrong code changes nothing");
});

test("reativa depois do 2FA", async () => {
	setup({ aliceSecondFactor: true });
	suspendAlice();
	const response = await sso();
	const { body } = await claim(response);
	const verified = await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken: body.challengeToken, code: "123456" }));
	assert.equal(verified.status, 200);
	const { token } = await verified.json();
	assert.equal(await userIdOf(token), "alice");
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'alice'").get().disabled, 0);
	assert.equal(identityOf("alice").state, "active");
	assert.ok(refreshTokenOf("alice"));
});

test("a suspended account without a provider sign-in pending is still refused at the second step", async () => {
	setup({ aliceSecondFactor: true });
	suspendAlice();
	// A challenge from the password route (not from the provider sign-in).
	const challengeToken = "mfa_password_challenge_1";
	sqlite.prepare("INSERT INTO login_challenges (id, user_id, token_hash, expires_at, created_at) VALUES ('lc-1', 'alice', ?, ?, 1)").run(await app.hashSessionToken(challengeToken), nowSeconds() + 300);
	assert.equal((await app.mfaVerify(post("/api/auth/mfa/verify", { challengeToken, code: "123456" }))).status, 403);
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'alice'").get().disabled, 1);
});

test("conta suspensa sem 2FA reativa no login SSO, como antes", async () => {
	setup();
	suspendAlice();
	const response = await sso();
	assert.equal(response.headers.get("Location"), "/login/sso");
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'alice'").get().disabled, 0);
	assert.equal(identityOf("alice").state, "active");
});
