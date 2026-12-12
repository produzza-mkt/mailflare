import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import bcrypt from "bcryptjs";
import { installSqlite } from "./helpers/fixtures.mjs";

// OpenID Connect sign-in (src/lib/auth/oidc/*, src/app/api/auth/oidc/*) against a provider simulated
// with a stubbed fetch: discovery, JWKS and the token endpoint, with ID tokens signed here.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(){return globalThis.oidc.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.oidc.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(){return globalThis.oidc.secret}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return globalThis.oidc.allow !== false}",
	"@/lib/auth/turnstile": "export async function verifyTurnstileToken(){return true}",
	"@/lib/auth/origin": "export function isSameOriginRequest(r){return r.headers.get('Sec-Fetch-Site')==='same-origin'} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/session": `
		export const SESSION_COOKIE='ep_session';
		export async function hashSessionToken(token){return 'hash-'+token}
		export async function getUserFromSession(env, token){return token ? globalThis.oidc.userForSession(token) : null}
		export function getSessionTokenFromRequestHeaders(request){const a=request.headers.get('Authorization');if(a&&a.startsWith('Bearer '))return a.slice(7);const m=(request.headers.get('Cookie')||'').match(/(?:^|;\\s*)ep_session=([^;]+)/);return m?m[1]:undefined}`,
	"@/lib/auth/cookies": "export async function getCurrentUser(env, request){const s=globalThis.oidc;const a=request.headers.get('Authorization');const m=(request.headers.get('Cookie')||'').match(/(?:^|;\\s*)ep_session=([^;]+)/);const t=a&&a.startsWith('Bearer ')?a.slice(7):m?m[1]:null;return t?s.userForSession(t):null}",
	"@/lib/api/auth": "export async function requireSessionUser(env, request){const s=globalThis.oidc;const a=request.headers.get('Authorization');const t=a&&a.startsWith('Bearer ')?a.slice(7):null;const user=t?s.userForSession(t):null;return user?{user,error:null}:{user:null,error:Response.json({error:'Unauthorized'},{status:401})}}",
	"@/lib/auth/login-response": "export async function completeLogin(env, request, userId){globalThis.oidc.logins.push(userId);const token='sess-'+userId;globalThis.oidc.sessions[token]=userId;globalThis.oidc.sqlite.prepare('INSERT OR IGNORE INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, 9999999999, 1)').run('sid-row-'+token, userId, 'hash-'+token);const h=new Headers({'Content-Type':'application/json'});h.append('Set-Cookie','ep_session='+token+'; Path=/; HttpOnly; SameSite=Lax');h.append('Set-Cookie','ep_accounts='+token+'; Path=/; HttpOnly; SameSite=Lax');return new Response(JSON.stringify({ok:true,token,redirect:'/inbox'}),{headers:h})}",
	"@/lib/auth/login-challenge": "export async function createLoginChallenge(env, userId){globalThis.oidc.challenges.push(userId);return 'mfa-challenge-'+userId}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(env, user, code){return code==='123456'?'totp':null}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(env, id){return globalThis.oidc.passkeys?.[id] ?? 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts: globalThis.oidc.licensed !== false}}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return globalThis.oidc.seatsFull ? 'full' : null}",
	"@/app/api/accounts/create": `export async function createAccountResponse(env, actor, input){
		const s=globalThis.oidc; s.created.push({actor: actor.id, input});
		const id='usr_new'; const host=s.sqlite.prepare('SELECT hostname FROM domains WHERE id = ?').get(input.domainId).hostname;
		s.sqlite.prepare("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, 'user', 1)").run(id, input.username+'@'+host, 'bcrypt:'+input.password.length, input.username);
		return Response.json({account:{id}},{status:201});
	}`,
};

async function bundle(name, exportLines, moduleMocks = mocks) {
	const directory = mkdtempSync(join(root, "node_modules", `${name}-test-`));
	after(() => rmSync(directory, { recursive: true, force: true }));
	await build({
		stdin: { contents: exportLines, resolveDir: root, sourcefile: `${name}-entry.ts`, loader: "ts" },
		outfile: join(directory, "entry.mjs"),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node24",
		packages: "external",
		alias: { "@": join(root, "src"), "next/server": "next/server.js" },
		logLevel: "silent",
		plugins: [{ name: `${name}-mocks`, setup(builder) {
			builder.onResolve({ filter: /.*/ }, ({ path }) => (path in moduleMocks ? { path, namespace: "mock" } : undefined));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: moduleMocks[path], loader: "js" }));
		} }],
	});
	return import(pathToFileURL(join(directory, "entry.mjs")).href);
}

const app = await bundle("oidc-sso", `
	export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
	export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
	export { POST as handover } from "./src/app/api/auth/oidc/handover/route.ts";
	export { GET as stepUpAvailability, POST as stepUpStart } from "./src/app/api/auth/oidc/step-up/route.ts";
	export { POST as login } from "./src/app/api/auth/login/route.ts";
	export { consumeStepUpGrant } from "./src/lib/auth/webauthn/grants.ts";
	export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
	export { validateIdToken } from "./src/lib/auth/oidc/id-token.ts";
	export { getOidcConfig, isPasswordLoginDisabled, oidcLoginOptions } from "./src/lib/auth/oidc/config.ts";
	export { safeNextPath, signValue, verifyValue } from "./src/lib/auth/oidc/utils.ts";
`);

// The same callback with the real completeLogin, createSession and Next's NextResponse: the session row
// and the ep_session cookie must reach the redirect.
const { "next/server": _nextServer, "@/lib/auth/login-response": _completeLogin, "@/lib/auth/session": _session, ...realLoginMocks } = mocks;
const realLogin = await bundle("oidc-sso-real-login", `
	export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
	export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
`, { ...realLoginMocks, "@/lib/mailboxes/audit": "export async function createAuditLog(){}" });

// ---- Provider simulation ----------------------------------------------------------------------

const ISSUER = "https://idp.test/application/o/mailflare/";
const CLIENT_ID = "mailflare-client";
const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const rsaOther = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const publicJwk = async (pair, kid) => ({ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid, use: "sig", key_ops: ["verify"], ext: true });
const JWK_RSA = await publicJwk(rsa, "rsa-1");
const JWK_RSA_NEW = await publicJwk(rsaOther, "rsa-2");
const JWK_EC = await publicJwk(ec, "ec-1");

async function signJwt(claims, { alg = "RS256", kid = "rsa-1", key = rsa.privateKey } = {}) {
	const input = `${enc({ alg, kid, typ: "JWT" })}.${enc(claims)}`;
	const params = alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
	const signature = new Uint8Array(await crypto.subtle.sign(params, key, new TextEncoder().encode(input)));
	return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

const now = () => Math.floor(Date.now() / 1000);
const baseClaims = (nonce, extra = {}) => ({ iss: ISSUER, sub: "idp-user-1", aud: CLIENT_ID, exp: now() + 300, iat: now(), nonce, email: "Alice@Example.com", email_verified: true, name: "Alice Doe", ...extra });

let provider;
function resetProvider() {
	provider = {
		jwks: [JWK_RSA, JWK_EC],
		jwksFetches: 0,
		tokenRequests: [],
		// Called with the token request and the authorization request's nonce; returns the ID token.
		idToken: (nonce) => signJwt(baseClaims(nonce)),
		lastNonce: null,
		refreshToken: null,
	};
}

globalThis.fetch = async (input, init = {}) => {
	const url = String(input);
	assert.equal(init.redirect, "manual", "issuer requests never follow redirects");
	if (url === `${ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`) {
		return Response.json({
			issuer: ISSUER,
			authorization_endpoint: "https://idp.test/application/o/authorize/",
			token_endpoint: "https://idp.test/application/o/token/",
			jwks_uri: `${ISSUER}jwks/`,
			code_challenge_methods_supported: ["plain", "S256"],
			token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
		});
	}
	if (url === `${ISSUER}jwks/`) {
		provider.jwksFetches += 1;
		return Response.json({ keys: provider.jwks });
	}
	if (url === "https://idp.test/application/o/token/") {
		const form = new URLSearchParams(String(init.body));
		provider.tokenRequests.push({ form, authorization: new Headers(init.headers).get("Authorization") });
		if (form.get("code") !== "good-code") return Response.json({ error: "invalid_grant" }, { status: 400 });
		return Response.json({ access_token: "at", token_type: "Bearer", id_token: await provider.idToken(provider.lastNonce), ...(provider.refreshToken ? { refresh_token: provider.refreshToken } : {}) });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- Database and app state ---------------------------------------------------------------------

const PASSWORD = "correct horse";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 4);
let sqlite;

function setup({ env = {}, extra = {} } = {}) {
	sqlite?.close();
	sqlite = installSqlite("oidc", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret value", ...env },
		secret: "installation-secret",
		logins: [],
		challenges: [],
		created: [],
		sessions: { "sess-alice": "alice", "sess-admin": "admin" },
		userForSession(token) {
			const id = this.sessions[token];
			const row = id && this.sqlite.prepare("SELECT * FROM users WHERE id = ?").get(id);
			return row ? { id: row.id, email: row.email, role: row.role, isPrimaryAdmin: !!row.is_primary_admin, disabled: !!row.disabled, deletedAt: row.deleted_at, securityVersion: row.security_version, requireSecondFactor: !!row.require_second_factor, totpEnabled: !!row.totp_enabled, totpSecret: row.totp_secret, passwordHash: row.password_hash } : null;
		},
		...extra,
	} });
	globalThis.oidc.sqlite = sqlite;
	sqlite.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
		('admin', 'admin@example.com', '${PASSWORD_HASH}', 'Admin', 'admin', 1, 1),
		('alice', 'alice@example.com', '${PASSWORD_HASH}', 'Alice', 'user', 0, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-1', 'admin', 'example.com', 'zone-1', 'active', 1);`);
}

/**
 * rc2 L3: alice has a password, so her first provider sign-in asks for it before binding (tests/rc2-oidc-link.test.mjs).
 * Tests about the rest of the sign-in start from an account already bound to the provider identity of `baseClaims`.
 */
function bindAlice() {
	sqlite.prepare("INSERT INTO oidc_identities (user_id, issuer, subject, state, bound_at, suspect_count, suspect_ambiguous, disabled_by_offboarding) VALUES ('alice', ?, 'idp-user-1', 'active', 1, 0, 0, 0)").run(ISSUER);
}

after(() => { sqlite?.close(); delete globalThis.oidc; });
beforeEach(() => { app.clearOidcProviderCache(); resetProvider(); });

// ---- Helpers driving the browser side ------------------------------------------------------------

const cookieValue = (response, name) => {
	for (const line of response.headers.getSetCookie()) {
		const [pair] = line.split(";");
		const index = pair.indexOf("=");
		if (pair.slice(0, index) === name) return decodeURIComponent(pair.slice(index + 1));
	}
	return undefined;
};
const cookieHeader = (cookies) => Object.entries(cookies).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");

async function startLogin(query = "") {
	const response = await app.start(new Request(`https://mail.test/api/auth/oidc/start${query}`));
	assert.equal(response.status, 303);
	const location = new URL(response.headers.get("Location"));
	provider.lastNonce = location.searchParams.get("nonce");
	return { response, location, flow: cookieValue(response, "__Host-ep_oidc_flow") };
}

async function callback({ flow, state, code = "good-code", extra = "", cookies = {} }) {
	const query = new URLSearchParams({ code, state });
	return app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${query}${extra}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": flow, ...cookies }) } }));
}

async function signIn(options = {}) {
	const started = await startLogin(options.query ?? "");
	if (options.idToken) provider.idToken = options.idToken;
	const response = await callback({ flow: started.flow, state: started.location.searchParams.get("state"), ...options.callback });
	return { started, response, location: response.headers.get("Location") };
}

const errorOf = (location) => new URL(location, "https://mail.test").searchParams.get("sso_error");

// ---- Configuration -------------------------------------------------------------------------------

test("the feature is inert while OIDC_ISSUER is unset", async () => {
	setup({ env: { OIDC_ISSUER: "" } });
	assert.equal(app.getOidcConfig(globalThis.oidc.env), null);
	assert.equal(app.oidcLoginOptions(globalThis.oidc.env), null);
	assert.equal(app.isPasswordLoginDisabled({ ...globalThis.oidc.env, OIDC_DISABLE_PASSWORD_LOGIN: "1" }), false);
	assert.equal((await app.start(new Request("https://mail.test/api/auth/oidc/start"))).status, 404);
	assert.equal((await app.callback(new Request("https://mail.test/api/auth/oidc/callback?code=x&state=y"))).status, 404);
	assert.equal((await app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" }, body: "{}" }))).status, 404);
	const stepUp = await app.stepUpAvailability(new Request("https://mail.test/api/auth/oidc/step-up?action=app_password.create", { headers: { Authorization: "Bearer sess-alice" } }));
	assert.deepEqual(await stepUp.json(), { available: false });
});

test("configuration needs APP_URL, a client and https, and always asks for openid", () => {
	const base = { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "c", OIDC_CLIENT_SECRET: "s", APP_URL: "https://mail.test/" };
	const config = app.getOidcConfig({ ...base, OIDC_SCOPES: "email profile" });
	assert.equal(config.redirectUri, "https://mail.test/api/auth/oidc/callback");
	assert.equal(config.scopes, "openid email profile");
	assert.equal(config.issuer, ISSUER, "the trailing slash is kept");
	assert.equal(config.autoProvision, false);
	assert.equal(config.disablePasswordLogin, false);
	assert.equal(config.trustMfa, false);
	assert.throws(() => app.getOidcConfig({ ...base, APP_URL: "" }), /APP_URL is required/);
	assert.throws(() => app.getOidcConfig({ ...base, OIDC_CLIENT_SECRET: "" }), /OIDC_CLIENT_SECRET/);
	assert.throws(() => app.getOidcConfig({ ...base, OIDC_ISSUER: "http://idp.internal/" }), /https/);
	assert.ok(app.getOidcConfig({ ...base, OIDC_ISSUER: "http://localhost:9000/application/o/x/" }));
});

// ---- Happy path ------------------------------------------------------------------------------------

test("a verified email signs in the matching account through completeLogin, and the page claims the token once", async () => {
	setup();
	bindAlice();
	const { started, response, location } = await signIn({ query: "?next=%2Fsettings%2Fapp-passwords" });
	const auth = started.location;
	assert.equal(auth.origin + auth.pathname, "https://idp.test/application/o/authorize/");
	assert.equal(auth.searchParams.get("response_type"), "code");
	assert.equal(auth.searchParams.get("client_id"), CLIENT_ID);
	assert.equal(auth.searchParams.get("redirect_uri"), "https://mail.test/api/auth/oidc/callback");
	assert.equal(auth.searchParams.get("code_challenge_method"), "S256");
	assert.match(auth.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
	assert.equal(auth.searchParams.get("prompt"), null, "a sign-in does not force re-authentication");
	assert.match(started.response.headers.getSetCookie()[0], /^__Host-ep_oidc_flow=.*; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);

	assert.equal(response.status, 303);
	assert.equal(location, "/login/sso", "relative, never the session token in the URL");
	assert.deepEqual(globalThis.oidc.logins, ["alice"]);
	assert.equal(cookieValue(response, "ep_session"), "sess-alice");
	assert.equal(cookieValue(response, "__Host-ep_oidc_flow"), "", "the flow cookie is cleared");
	const [request] = provider.tokenRequests;
	assert.equal(request.form.get("grant_type"), "authorization_code");
	assert.equal(request.form.get("redirect_uri"), "https://mail.test/api/auth/oidc/callback");
	assert.match(request.form.get("code_verifier"), /^[A-Za-z0-9_-]{64}$/);
	assert.equal(request.form.get("client_secret"), null, "client_secret_basic by default");
	assert.equal(request.authorization, `Basic ${btoa("mailflare-client:s3cret+value")}`);

	const result = cookieValue(response, "__Host-ep_oidc_result");
	const claim = (headers = { "Sec-Fetch-Site": "same-origin" }, session = "sess-alice") =>
		app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { ...headers, Cookie: cookieHeader({ "__Host-ep_oidc_result": result, ep_session: session }) }, body: JSON.stringify({ kind: "login" }) }));
	assert.equal((await claim({ "Sec-Fetch-Site": "cross-site" })).status, 403);
	assert.equal((await claim(undefined, "sess-admin")).status, 401, "only the session the callback created");
	const claimed = await claim();
	assert.equal(claimed.status, 200);
	assert.deepEqual(await claimed.json(), { ok: true, token: "sess-alice", redirect: "/settings/app-passwords" });
	assert.equal(cookieValue(claimed, "__Host-ep_oidc_result"), "", "claimed once: the cookie is cleared");
});

test("ES256 ID tokens are accepted", async () => {
	setup();
	bindAlice();
	const { location } = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce), { alg: "ES256", kid: "ec-1", key: ec.privateKey }) });
	assert.equal(location, "/login/sso");
});

test("an unknown kid refetches the key set once, then signs in with the rotated key", async () => {
	setup();
	bindAlice();
	await signIn();
	assert.equal(provider.jwksFetches, 1);
	provider.jwks = [JWK_RSA_NEW];
	const { location } = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce), { kid: "rsa-2", key: rsaOther.privateKey }) });
	assert.equal(location, "/login/sso");
	assert.equal(provider.jwksFetches, 2);
	const unknown = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce), { kid: "rsa-9", key: rsaOther.privateKey }) });
	assert.equal(errorOf(unknown.location), "invalid");
	assert.equal(provider.jwksFetches, 3, "exactly one refetch for the unknown kid");
});

// ---- ID token validation ---------------------------------------------------------------------------

for (const [name, idToken] of [
	["wrong issuer", (nonce) => signJwt(baseClaims(nonce, { iss: "https://evil.test/" }))],
	["issuer without its trailing slash", (nonce) => signJwt(baseClaims(nonce, { iss: ISSUER.replace(/\/$/, "") }))],
	["wrong audience", (nonce) => signJwt(baseClaims(nonce, { aud: "someone-else" }))],
	["several audiences without azp", (nonce) => signJwt(baseClaims(nonce, { aud: [CLIENT_ID, "other"] }))],
	["azp for another client", (nonce) => signJwt(baseClaims(nonce, { aud: [CLIENT_ID, "other"], azp: "other" }))],
	["expired", (nonce) => signJwt(baseClaims(nonce, { exp: now() - 120, iat: now() - 600 }))],
	["issued in the future", (nonce) => signJwt(baseClaims(nonce, { iat: now() + 600 }))],
	["wrong nonce", () => signJwt(baseClaims("another-nonce"))],
	["bad signature", (nonce) => signJwt(baseClaims(nonce), { kid: "rsa-1", key: rsaOther.privateKey })],
	["alg none", async (nonce) => `${enc({ alg: "none" })}.${enc(baseClaims(nonce))}.`],
	["HS256 keyed with the client secret", async (nonce) => {
		const input = `${enc({ alg: "HS256", kid: "rsa-1" })}.${enc(baseClaims(nonce))}`;
		const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("s3cret value"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
		return `${input}.${Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input))).toString("base64url")}`;
	}],
]) {
	test(`an ID token with ${name} is refused`, async () => {
		setup();
		const { location } = await signIn({ idToken });
		assert.equal(errorOf(location), "invalid");
		assert.deepEqual(globalThis.oidc.logins, []);
	});
}

test("validateIdToken accepts a second audience when azp names this client, and checks auth_time for step-ups", async () => {
	const getKeys = async () => [JWK_RSA];
	const claims = await app.validateIdToken(await signJwt(baseClaims("n", { aud: [CLIENT_ID, "api"], azp: CLIENT_ID })), { issuer: ISSUER, clientId: CLIENT_ID, nonce: "n", getKeys });
	assert.equal(claims.sub, "idp-user-1");
	const started = now();
	await assert.rejects(app.validateIdToken(await signJwt(baseClaims("n")), { issuer: ISSUER, clientId: CLIENT_ID, nonce: "n", getKeys, authenticatedAfter: started }), /missing auth_time/);
	await assert.rejects(app.validateIdToken(await signJwt(baseClaims("n", { auth_time: started - 3600 })), { issuer: ISSUER, clientId: CLIENT_ID, nonce: "n", getKeys, authenticatedAfter: started }), /stale auth_time/);
	assert.ok(await app.validateIdToken(await signJwt(baseClaims("n", { auth_time: started })), { issuer: ISSUER, clientId: CLIENT_ID, nonce: "n", getKeys, authenticatedAfter: started }));
});

// ---- Flow state ------------------------------------------------------------------------------------

test("a mismatched state is refused before the code is exchanged", async () => {
	setup();
	const started = await startLogin();
	const response = await callback({ flow: started.flow, state: "not-the-state" });
	assert.equal(errorOf(response.headers.get("Location")), "invalid");
	assert.equal(provider.tokenRequests.length, 0);
	assert.equal(cookieValue(response, "__Host-ep_oidc_flow"), "");
});

test("a missing, tampered, foreign or expired flow cookie is refused", async () => {
	setup();
	const started = await startLogin();
	const state = started.location.searchParams.get("state");
	assert.equal(errorOf((await callback({ flow: undefined, state })).headers.get("Location")), "expired");
	const [payload, signature] = started.flow.split(".");
	const decoded = JSON.parse(Buffer.from(payload, "base64url").toString());
	const tampered = `${enc({ ...decoded, next: "/admin" })}.${signature}`;
	assert.equal(errorOf((await callback({ flow: tampered, state })).headers.get("Location")), "expired");
	const forged = await app.signValue("some-other-secret", "flow", decoded);
	assert.equal(errorOf((await callback({ flow: forged, state })).headers.get("Location")), "expired");
	const asResult = await app.signValue("installation-secret", "result", decoded);
	assert.equal(errorOf((await callback({ flow: asResult, state })).headers.get("Location")), "expired", "a value signed for another cookie does not verify");
	const expired = await app.signValue("installation-secret", "flow", { ...decoded, exp: now() - 1 });
	assert.equal(errorOf((await callback({ flow: expired, state })).headers.get("Location")), "expired");
	assert.equal(provider.tokenRequests.length, 0);
});

test("a provider error is reported by code only", async () => {
	setup();
	const started = await startLogin();
	const response = await callback({ flow: started.flow, state: started.location.searchParams.get("state"), code: "", extra: "&error=access_denied&error_description=%3Cscript%3E" });
	const location = response.headers.get("Location");
	assert.equal(errorOf(location), "cancelled");
	assert.doesNotMatch(location, /script/);
});

test("a refused code is an invalid sign-in", async () => {
	setup();
	const { location } = await signIn({ callback: { code: "bad-code" } });
	assert.equal(errorOf(location), "unavailable");
	assert.deepEqual(globalThis.oidc.logins, []);
});

// ---- Accounts --------------------------------------------------------------------------------------

test("email_verified must be the boolean true", async () => {
	for (const value of [undefined, false, "true"]) {
		setup();
		app.clearOidcProviderCache();
		const { location } = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email_verified: value })) });
		assert.equal(errorOf(location), "email_unverified", String(value));
		assert.deepEqual(globalThis.oidc.logins, []);
	}
});

test("disabled and deleted accounts cannot sign in", async () => {
	for (const update of ["disabled = 1", "deleted_at = 5"]) {
		setup();
		sqlite.exec(`UPDATE users SET ${update} WHERE id = 'alice'`);
		const { location } = await signIn();
		assert.equal(errorOf(location), "account_disabled", update);
		assert.deepEqual(globalThis.oidc.logins, []);
	}
});

test("an unknown address is refused without auto-provisioning", async () => {
	setup();
	const { location } = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "bob@example.com" })) });
	assert.equal(errorOf(location), "no_account");
	assert.equal(globalThis.oidc.created.length, 0);
});

test("auto-provisioning creates a user account on a managed domain through the admin create path", async () => {
	setup({ env: { OIDC_AUTO_PROVISION: "1" } });
	const { location } = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "Bob@Example.com", name: "Bob Builder" })) });
	assert.equal(location, "/login/sso");
	const [call] = globalThis.oidc.created;
	assert.equal(call.actor, "admin", "the domain owner acts");
	assert.equal(call.input.username, "bob");
	assert.equal(call.input.domainId, "dom-1");
	assert.equal(call.input.role, "user");
	assert.equal(call.input.useAllDomains, false);
	assert.ok(call.input.password.length >= 32, "a random password nobody is shown");
	assert.deepEqual(globalThis.oidc.logins, ["usr_new"]);
	assert.equal(sqlite.prepare("SELECT name FROM users WHERE id = 'usr_new'").get().name, "Bob Builder");
});

test("auto-provisioning refuses other domains, invalid local parts and a full license", async () => {
	setup({ env: { OIDC_AUTO_PROVISION: "1" } });
	assert.equal(errorOf((await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "bob@elsewhere.test" })) })).location), "provision_domain");
	assert.equal(errorOf((await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "bob+tag@example.com" })) })).location), "provision_domain");
	globalThis.oidc.seatsFull = true;
	assert.equal(errorOf((await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "bob@example.com" })) })).location), "provision_seats");
	globalThis.oidc.seatsFull = false;
	globalThis.oidc.licensed = false;
	assert.equal(errorOf((await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "bob@example.com" })) })).location), "provision_seats");
	assert.equal(globalThis.oidc.created.length, 0);
	assert.deepEqual(globalThis.oidc.logins, []);
});

// ---- Second factor ---------------------------------------------------------------------------------

test("an account that requires a second step gets the usual login challenge unless OIDC_TRUST_MFA is set", async () => {
	setup();
	bindAlice();
	sqlite.exec("UPDATE users SET require_second_factor = 1, totp_enabled = 1, totp_secret = 'S' WHERE id = 'alice'");
	const { response, location } = await signIn({ query: "?next=%2Fcalendar" });
	assert.equal(location, "/login?sso=mfa");
	assert.deepEqual(globalThis.oidc.logins, [], "no session yet");
	assert.deepEqual(globalThis.oidc.challenges, ["alice"]);
	assert.doesNotMatch(location, /challenge/);
	const claimed = await app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin", Cookie: cookieHeader({ "__Host-ep_oidc_result": cookieValue(response, "__Host-ep_oidc_result") }) }, body: JSON.stringify({ kind: "login" }) }));
	assert.deepEqual(await claimed.json(), { ok: true, mfaRequired: true, challengeToken: "mfa-challenge-alice", methods: ["totp"], redirect: "/calendar" });

	setup({ env: { OIDC_TRUST_MFA: "1" } });
	bindAlice();
	sqlite.exec("UPDATE users SET require_second_factor = 1, totp_enabled = 1, totp_secret = 'S' WHERE id = 'alice'");
	assert.equal((await signIn()).location, "/login/sso");
	assert.deepEqual(globalThis.oidc.logins, ["alice"]);
});

// ---- next ------------------------------------------------------------------------------------------

test("next keeps only same-origin paths", () => {
	for (const value of ["https://evil.test/", "//evil.test", "/\\evil.test", "\\\\evil.test", "javascript:alert(1)", "/\r\nSet-Cookie:x", "/\u0000x", "evil.test", "/api/auth/logout", "/login", "", null, 7]) {
		assert.equal(app.safeNextPath(value), "/inbox", JSON.stringify(value));
	}
	assert.equal(app.safeNextPath("/settings/app-passwords?x=1#y"), "/settings/app-passwords?x=1#y");
	assert.equal(app.safeNextPath("/a/../b"), "/b");
	assert.equal(app.safeNextPath("/%0d%0ax"), "/%0d%0ax", "percent-encoded bytes stay encoded");
});

test("an open-redirect next falls back to the inbox through the whole flow", async () => {
	setup();
	const { response } = await signIn({ query: `?next=${encodeURIComponent("//evil.test/phish")}` });
	const claimed = await app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin", Cookie: cookieHeader({ "__Host-ep_oidc_result": cookieValue(response, "__Host-ep_oidc_result"), ep_session: "sess-alice" }) }, body: JSON.stringify({ kind: "login" }) }));
	assert.equal((await claimed.json()).redirect, "/inbox");
});

// ---- Rate limit ------------------------------------------------------------------------------------

test("start and callback use the login rate limiter", async () => {
	setup();
	const started = await startLogin();
	globalThis.oidc.allow = false;
	assert.equal(errorOf((await app.start(new Request("https://mail.test/api/auth/oidc/start"))).headers.get("Location")), "rate_limited");
	assert.equal(errorOf((await callback({ flow: started.flow, state: started.location.searchParams.get("state") })).headers.get("Location")), "rate_limited");
	assert.equal(provider.tokenRequests.length, 0);
});

// ---- Password login switch -------------------------------------------------------------------------

const passwordLogin = (email) => app.login(new Request("https://mail.test/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) }));

test("OIDC_DISABLE_PASSWORD_LOGIN refuses password sign-in except for the primary admin", async () => {
	setup({ env: { OIDC_DISABLE_PASSWORD_LOGIN: "1" } });
	const refused = await passwordLogin("alice@example.com");
	assert.equal(refused.status, 403);
	assert.equal((await refused.json()).code, "password_login_disabled");
	const wrong = await app.login(new Request("https://mail.test/api/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "alice@example.com", password: "nope" }) }));
	assert.equal((await wrong.json()).code, "invalid_credentials", "a wrong password still looks the same");
	assert.equal((await passwordLogin("admin@example.com")).status, 200, "break-glass");
	assert.deepEqual(globalThis.oidc.logins, ["admin"]);

	setup();
	assert.equal((await passwordLogin("alice@example.com")).status, 200, "password sign-in keeps working by default");
	setup({ env: { OIDC_DISABLE_PASSWORD_LOGIN: "1", OIDC_ISSUER: "" } });
	assert.equal((await passwordLogin("alice@example.com")).status, 200, "the switch needs OIDC configured");
});

// ---- Step-up ---------------------------------------------------------------------------------------

async function startStepUp({ action = "app_password.create", code, bearer = "sess-alice", returnTo = "/settings/app-passwords?oidc_step_up=old" } = {}) {
	const response = await app.stepUpStart(new Request("https://mail.test/api/auth/oidc/step-up", { method: "POST", headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" }, body: JSON.stringify({ action, code, returnTo }) }));
	if (response.status !== 200) return { response };
	const url = new URL((await response.json()).url);
	provider.lastNonce = url.searchParams.get("nonce");
	return { response, url, flow: cookieValue(response, "__Host-ep_oidc_flow") };
}

const grants = () => sqlite.prepare("SELECT * FROM auth_step_ups").all();

test("a step-up re-authenticates at the provider and mints a grant for this session and action", async () => {
	setup();
	const started = await startStepUp();
	assert.equal(started.url.searchParams.get("prompt"), "login");
	assert.equal(started.url.searchParams.get("max_age"), "0");
	assert.equal(started.url.searchParams.get("login_hint"), "alice@example.com");
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now() }));
	const response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.equal(response.headers.get("Location"), "/settings/app-passwords?oidc_step_up=app_password.create");
	assert.deepEqual(globalThis.oidc.logins, [], "a step-up never creates a session");
	const [grant] = grants();
	assert.equal(grant.user_id, "alice");
	assert.equal(grant.purpose, "app_password.create");
	assert.equal(grant.session_hash, "hash-sess-alice");

	const result = cookieValue(response, "__Host-ep_oidc_result");
	const claim = (bearer, action = "app_password.create") => app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin", Authorization: `Bearer ${bearer}`, Cookie: cookieHeader({ "__Host-ep_oidc_result": result }) }, body: JSON.stringify({ kind: "step_up", action }) }));
	assert.equal((await claim("sess-alice", "passkey.add")).status, 409, "another action gets nothing");
	assert.equal((await claim("sess-admin")).status, 401, "another account gets nothing");
	const claimed = await claim("sess-alice");
	const { stepUpToken } = await claimed.json();
	assert.ok(stepUpToken);
	assert.equal(await app.consumeStepUpGrant({}, { token: stepUpToken, userId: "alice", sessionToken: "sess-alice", action: "passkey.add" }), false);
	assert.equal(await app.consumeStepUpGrant({}, { token: stepUpToken, userId: "alice", sessionToken: "sess-admin", action: "app_password.create" }), false);
	assert.equal(await app.consumeStepUpGrant({}, { token: stepUpToken, userId: "alice", sessionToken: "sess-alice", action: "app_password.create" }), true);
	assert.equal(await app.consumeStepUpGrant({}, { token: stepUpToken, userId: "alice", sessionToken: "sess-alice", action: "app_password.create" }), false, "single use");
});

test("a step-up grant needs a fresh auth_time", async () => {
	for (const authTime of [undefined, now() - 3600]) {
		setup();
		const started = await startStepUp();
		provider.idToken = (nonce) => signJwt(baseClaims(nonce, authTime === undefined ? {} : { auth_time: authTime }));
		const response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
		assert.equal(response.headers.get("Location"), "/settings/app-passwords?oidc_step_up_error=invalid", String(authTime));
		assert.equal(grants().length, 0);
	}
});

test("a step-up refuses another provider account, another session and a security change", async () => {
	setup();
	let started = await startStepUp();
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now(), email: "admin@example.com" }));
	let response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.match(response.headers.get("Location"), /oidc_step_up_error=wrong_account/);

	app.clearOidcProviderCache();
	started = await startStepUp();
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now() }));
	response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-admin" } });
	assert.match(response.headers.get("Location"), /oidc_step_up_error=session_changed/);

	started = await startStepUp();
	sqlite.exec("UPDATE users SET security_version = security_version + 1 WHERE id = 'alice'");
	response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.match(response.headers.get("Location"), /oidc_step_up_error=session_changed/);
	assert.equal(grants().length, 0);
});

test("a step-up keeps the second-factor rules: a code where the password path needs one, never for passkey-only accounts", async () => {
	setup();
	sqlite.exec("UPDATE users SET require_second_factor = 1, totp_enabled = 1, totp_secret = 'S' WHERE id = 'alice'");
	const availability = await app.stepUpAvailability(new Request("https://mail.test/api/auth/oidc/step-up?action=app_password.create", { headers: { Authorization: "Bearer sess-alice" } }));
	assert.deepEqual(await availability.json(), { available: true, codeRequired: true, label: null });
	assert.equal((await startStepUp()).response.status, 401, "no code");
	assert.equal((await startStepUp({ code: "000000" })).response.status, 401, "wrong code");
	const started = await startStepUp({ code: "123456" });
	assert.equal(started.response.status, 200);
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now() }));
	const response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.match(response.headers.get("Location"), /oidc_step_up=app_password.create$/);

	setup();
	sqlite.exec("UPDATE users SET passkey_count = 1, require_second_factor = 1 WHERE id = 'alice'");
	assert.equal((await startStepUp()).response.status, 409, "passkey-only second factor: use the passkey");
	setup();
	sqlite.exec("UPDATE users SET totp_enabled = 1, totp_secret = 'S' WHERE id = 'alice'");
	assert.equal((await startStepUp({ action: "mfa.disable" })).response.status, 401, "turning the authenticator off always needs its code");
	assert.equal((await startStepUp({ action: "admin.password_reset" })).response.status, 403, "admin actions need an admin");
	setup({ env: { OIDC_TRUST_MFA: "1" } });
	sqlite.exec("UPDATE users SET passkey_count = 1, require_second_factor = 1 WHERE id = 'alice'");
	assert.equal((await startStepUp()).response.status, 200, "OIDC_TRUST_MFA counts the provider as the second step");
});

test("with the real completeLogin, the callback creates a session row and carries its cookie on the redirect", async () => {
	setup();
	bindAlice();
	const started = await realLogin.start(new Request("https://mail.test/api/auth/oidc/start"));
	const location = new URL(started.headers.get("Location"));
	provider.lastNonce = location.searchParams.get("nonce");
	const response = await realLogin.callback(new Request(`https://mail.test/api/auth/oidc/callback?code=good-code&state=${location.searchParams.get("state")}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow") }) } }));
	assert.equal(response.headers.get("Location"), "/login/sso");
	const token = cookieValue(response, "ep_session");
	assert.match(token, /^sess_/);
	const rows = sqlite.prepare("SELECT user_id, token_hash FROM sessions").all();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].user_id, "alice");
	assert.notEqual(rows[0].token_hash, token, "only the hash is stored");
	assert.ok(cookieValue(response, "__Host-ep_oidc_result"));
});

// ---- Fork: provider identity binding and offboarding inputs (docs/sso-oidc.md, "Offboarding") -------

const identityOf = (id) => sqlite.prepare("SELECT * FROM oidc_identities WHERE user_id = ?").get(id);

test("the first sign-in binds the account to iss + sub; another sub asserting the same email is refused", async () => {
	setup();
	// rc2 L3: alice has a password, so email alone does not bind: the sign-in asks for it (tests/rc2-oidc-link.test.mjs).
	assert.equal((await signIn()).location, "/login?sso=link");
	assert.equal(identityOf("alice"), undefined);
	// Bound (by the password confirmation, covered there): the bound sub signs in, another sub is refused.
	bindAlice();
	assert.equal((await signIn()).location, "/login/sso");
	assert.deepEqual({ issuer: identityOf("alice").issuer, subject: identityOf("alice").subject }, { issuer: ISSUER, subject: "idp-user-1" });
	const other = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { sub: "idp-user-2" })) });
	assert.equal(errorOf(other.location), "wrong_account");
	const renamed = await signIn({ idToken: (nonce) => signJwt(baseClaims(nonce, { email: "alice.renamed@example.com" })) });
	assert.equal(renamed.location, "/login/sso", "the bound sub still signs in after a rename at the provider");
	assert.deepEqual(globalThis.oidc.logins, ["alice", "alice"]);
});

test("a step-up of a bound account must come from its own sub, not just its email", async () => {
	setup();
	bindAlice();
	app.clearOidcProviderCache();
	let started = await startStepUp();
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now(), sub: "idp-user-2" }));
	let response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.match(response.headers.get("Location"), /oidc_step_up_error=wrong_account/);
	started = await startStepUp();
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now(), email: "alice.renamed@example.com" }));
	response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
	assert.match(response.headers.get("Location"), /oidc_step_up=app_password.create$/, "its own sub passes even with another email");
});

test("with OIDC_OFFBOARDING, sign-in asks for offline_access and keeps the refresh token encrypted and the provider sid", async () => {
	setup({ env: { OIDC_OFFBOARDING: "1" } });
	bindAlice();
	provider.refreshToken = "provider-refresh-token-1";
	provider.idToken = (nonce) => signJwt(baseClaims(nonce, { sid: "authentik-session-1" }));
	const started = await realLogin.start(new Request("https://mail.test/api/auth/oidc/start"));
	const location = new URL(started.headers.get("Location"));
	assert.equal(location.searchParams.get("scope"), "openid email profile offline_access");
	provider.lastNonce = location.searchParams.get("nonce");
	const response = await realLogin.callback(new Request(`https://mail.test/api/auth/oidc/callback?code=good-code&state=${location.searchParams.get("state")}`, { headers: { Cookie: cookieHeader({ "__Host-ep_oidc_flow": cookieValue(started, "__Host-ep_oidc_flow") }) } }));
	assert.equal(response.headers.get("Location"), "/login/sso");
	const stored = sqlite.prepare("SELECT token FROM oidc_refresh_tokens WHERE user_id = 'alice'").get();
	assert.match(stored.token, /^v1\./);
	assert.equal(stored.token.includes("provider-refresh-token-1"), false, "never stored in the clear");
	const [session] = sqlite.prepare("SELECT s.user_id, o.sid FROM sessions s JOIN oidc_sessions o ON o.session_id = s.id").all();
	assert.deepEqual({ ...session }, { user_id: "alice", sid: "authentik-session-1" });
	assert.equal(identityOf("alice").state, "active");
});

test("the provider confirmation also covers API keys and MCP key send approval (fork: widened step-up)", async () => {
	for (const action of ["api_key.create", "mcp_key.approve_own_sends"]) {
		setup();
		const started = await startStepUp({ action, returnTo: "/settings/api-keys" });
		assert.equal(started.response.status, 200, action);
		provider.idToken = (nonce) => signJwt(baseClaims(nonce, { auth_time: now() }));
		const response = await callback({ flow: started.flow, state: started.url.searchParams.get("state"), cookies: { ep_session: "sess-alice" } });
		assert.equal(response.headers.get("Location"), `/settings/api-keys?oidc_step_up=${action}`);
		const result = cookieValue(response, "__Host-ep_oidc_result");
		const claimed = await app.handover(new Request("https://mail.test/api/auth/oidc/handover", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin", Authorization: "Bearer sess-alice", Cookie: cookieHeader({ "__Host-ep_oidc_result": result }) }, body: JSON.stringify({ kind: "step_up", action }) }));
		const { stepUpToken } = await claimed.json();
		assert.equal(await app.consumeStepUpGrant({}, { token: stepUpToken, userId: "alice", sessionToken: "sess-alice", action }), true, action);
	}
});

test("the API keys page keeps its draft across the provider round trip for ten minutes, and reads the returned action", async () => {
	const { decodeApiKeyOidcDraft, returnedOidcStepUpAction } = await bundle("api-keys-oidc-draft", `export { decodeApiKeyOidcDraft, returnedOidcStepUpAction } from "./src/components/settings/api-keys-oidc-draft.ts";`);
	const at = Date.now();
	const draft = { kind: "create", name: "Script", mcpAllowed: true, scopes: ["mcp:read"], mailboxIds: ["mb-1"], savedAt: at };
	assert.deepEqual(decodeApiKeyOidcDraft(JSON.stringify(draft), at + 60_000), draft);
	assert.equal(decodeApiKeyOidcDraft(JSON.stringify(draft), at + 11 * 60_000), null, "expired");
	assert.equal(decodeApiKeyOidcDraft("{not json", at), null);
	assert.equal(decodeApiKeyOidcDraft(JSON.stringify({ ...draft, scopes: "mcp:read" }), at), null);
	assert.deepEqual(decodeApiKeyOidcDraft(JSON.stringify({ kind: "approve_own_sends", keyId: "key-1", savedAt: at }), at), { kind: "approve_own_sends", keyId: "key-1", savedAt: at });
	assert.equal(returnedOidcStepUpAction("?oidc_step_up=api_key.create"), "api_key.create");
	assert.equal(returnedOidcStepUpAction("?oidc_step_up_error=wrong_account"), "error");
	assert.equal(returnedOidcStepUpAction("?tab=1"), null);
});
