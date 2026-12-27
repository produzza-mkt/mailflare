import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { loadFixture } from "./helpers/fixtures.mjs";
import { startIdp } from "./helpers/oidc-idp.mjs";

const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

// The session module and `@/lib/auth/cookies` are the real ones: a request is authenticated from its
// own Cookie / Authorization headers, as in production. Only `next/headers` is request-aware.
const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"next/headers":
		"export async function cookies(){const h=globalThis.oidcRoute.request?.headers.get('Cookie')??'';return {get(name){const m=h.match(new RegExp('(?:^|;\\\\s*)'+name+'=([^;]+)'));return m?{name,value:decodeURIComponent(m[1])}:undefined}}}",
	"@/db": "export function getDb(){return globalThis.oidcRoute.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.oidcRoute.env}",
	"@/lib/api/auth":
		"import {getCurrentUser} from '@/lib/auth/cookies';export async function requireSessionUser(env,request){const user=await getCurrentUser(env,request);return user?{user,error:null}:{user:null,error:Response.json({error:'Unauthorized'},{status:401})}}",
	"@/lib/auth/webauthn/config": "export function getPublicOrigin(env){return env.APP_URL}",
	"@/lib/auth/activity": "export async function recordAuthActivity(env,input){globalThis.oidcRoute.audit.push(input.action+':'+input.userId)}",
	"@/lib/auth/login-response":
		"export async function completeLogin(env,request,userId,options){globalThis.oidcRoute.logins.push({userId,options});return Response.json({ok:true,token:'tok-'+userId,redirect:'/inbox',...options.body})}",
};

const load = (name, entryPoint, extra) => loadFixture({ name, entryPoint, mocks: extra ?? mocks });
const fixtures = {
	start: await load("oidc-link-start", "src/app/api/auth/oidc/start/route.ts"),
	callback: await load("oidc-link-callback", "src/app/api/auth/oidc/callback/route.ts"),
	complete: await load("oidc-link-complete", "src/app/api/auth/oidc/complete/route.ts"),
	unlink: await load("oidc-link-settings", "src/app/api/settings/oidc/route.ts"),
	security: await load("oidc-link-security", "src/app/api/settings/security/route.ts"),
	grants: await load("oidc-link-grants", "src/lib/auth/webauthn/grants.ts"),
	session: await load("oidc-link-session", "src/lib/auth/session.ts"),
	loginResponse: await load("oidc-link-login-response", "src/lib/auth/login-response.ts", {
		"next/server":
			"export const NextResponse={json:(data,init)=>{const r=Response.json(data,init);r.cookies={set(name,value,options){globalThis.oidcCookieSets.push({name,value,options})}};return r}};",
		"next/headers": "export async function cookies(){return {get(){return undefined}}}",
		"@/lib/auth/session": "export const SESSION_COOKIE='ep_session';export async function createSession(){return 'tok-session'}",
		"@/lib/auth/activity": "export async function recordAuthActivity(){}",
		"@/lib/auth/accounts": "export const ACCOUNTS_COOKIE='ep_accounts';export async function rememberLogin(){}",
	}),
};
const start = await fixtures.start.import();
const callbackRoute = await fixtures.callback.import();
const complete = await fixtures.complete.import();
const unlinkRoute = await fixtures.unlink.import();
const securityRoute = await fixtures.security.import();
const { createStepUpGrant } = await fixtures.grants.import();
const { createSession } = await fixtures.session.import();
const { completeLogin } = await fixtures.loginResponse.import();

const ORIGIN = "https://mail.test";
const HASH = "$2a$12$abcdefghijklmnopqrstuuabcdefghijklmnopqrstuvwxyz01234";
let idp;
let sqlite;
const idpsToClose = [];

before(async () => {
	idp = await startIdp();
});
after(async () => {
	sqlite?.close();
	delete globalThis.oidcRoute;
	delete globalThis.oidcCookieSets;
	for (const fixture of Object.values(fixtures)) fixture.dispose();
	await Promise.all([idp, ...idpsToClose].map((provider) => provider?.close()));
});

function setup({ env = {}, provider = idp, linked = false, u1Hash = HASH } = {}) {
	sqlite?.close();
	const database = new DatabaseSync(":memory:");
	database.exec(schema);
	database.exec("PRAGMA foreign_keys = ON");
	const db = drizzle(async (sql, params, method) => {
		await new Promise((resolve) => setImmediate(resolve));
		const query = database.prepare(sql);
		if (method === "run") {
			query.run(...params);
			return { rows: [] };
		}
		query.setReturnArrays(true);
		return { rows: query.all(...params) };
	});
	sqlite = database;
	globalThis.oidcRoute = {
		db,
		audit: [],
		logins: [],
		request: null,
		env: {
			APP_URL: ORIGIN,
			COWORKINC_OIDC_ISSUER: provider.issuer,
			COWORKINC_OIDC_CLIENT_ID: provider.clientId,
			COWORKINC_OIDC_CLIENT_SECRET: provider.clientSecret,
			COWORKINC_OIDC_LABEL: "Acme ID",
			COWORKINC_OIDC_REQUIRED_CLAIMS: '{"idp":"github"}',
			...env,
		},
	};
	sqlite
		.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'owner@mail.test', 'Owner', ?, 'admin', 1), ('u2', 'hello@mail.test', 'Other', ?, 'user', 1)")
		.run(u1Hash, HASH);
	if (linked) {
		sqlite
			.prepare("INSERT INTO user_identities (id, issuer, subject, user_id, created_at) VALUES ('i1', ?, 'kc-owner', 'u1', 1)")
			.run(provider.issuer);
	}
}

/** Every handler call sets the request `next/headers` reads cookies from, as Next's async storage would. */
function call(handler, request) {
	globalThis.oidcRoute.request = request;
	return handler(request);
}

const count = (sql) => sqlite.prepare(sql).get().n;
const attempts = () => count("SELECT count(*) AS n FROM oidc_attempts");
const identities = () => sqlite.prepare("SELECT user_id, issuer, subject FROM user_identities ORDER BY id").all().map((row) => ({ ...row }));
const unspentGrants = () => count("SELECT count(*) AS n FROM auth_step_ups WHERE used_at IS NULL");
const spentGrants = () => count("SELECT count(*) AS n FROM auth_step_ups WHERE used_at IS NOT NULL");
const sessionCount = (userId) => count(`SELECT count(*) AS n FROM sessions WHERE user_id = '${userId}'`);
const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith("ep_oidc="))?.split(";")[0];
const target = (res) => {
	const url = new URL(res.headers.get("location"));
	url.searchParams.delete("reason");
	return url.pathname + url.search;
};
const reasonOf = (res) => new URL(res.headers.get("location")).searchParams.get("reason");
const ticketOf = (res) => new URL(res.headers.get("location")).hash.match(/^#oidc=(\S+)$/)?.[1] ?? null;

/** A real session row; `cookie` is the pair a browser sends. */
async function signIn(userId) {
	const token = await createSession(globalThis.oidcRoute.env, userId);
	return { token, cookie: `ep_session=${token}` };
}

function grant(userId, sessionToken, action = "oidc.link") {
	const { security_version: version } = sqlite.prepare("SELECT security_version FROM users WHERE id = ?").get(userId);
	return createStepUpGrant({}, { userId, sessionToken, action, expectedActorSecurityVersion: version });
}

const jsonRequest = (path, method, body, headers = {}) =>
	new Request(`${ORIGIN}${path}`, {
		method,
		headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers },
		body: typeof body === "string" ? body : JSON.stringify(body),
	});

const linkStart = (headers, body) => call(start.POST, jsonRequest("/api/auth/oidc/start", "POST", body, headers));
const unlink = (headers, body) => call(unlinkRoute.DELETE, jsonRequest("/api/settings/oidc", "DELETE", body, headers));

/** POST start for a link; on 200 the IdP URL comes back as JSON. */
async function begin({ cookie, stepUpToken, headers = {} }) {
	const res = await linkStart({ ...(cookie ? { Cookie: cookie } : {}), ...headers }, { purpose: "link", stepUpToken });
	let location = null;
	if (res.status === 200) location = new URL((await res.clone().json()).url);
	return { res, location, binding: cookieOf(res) };
}

/** The IdP's redirect: a top-level cross-site GET with only the cookies, never an Authorization header. */
function callback(query, headers) {
	const url = new URL(`${ORIGIN}/api/auth/oidc/callback`);
	for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
	return call(callbackRoute.GET, new Request(url, { headers: { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", ...headers } }));
}

async function finish(location, headers, { authorize = {} } = {}) {
	const { code, state } = await idp.authorize(location.href, authorize);
	return callback({ state, code }, headers);
}

const browser = (...cookies) => ({ Cookie: cookies.filter(Boolean).join("; ") });

/** A complete link by `user`: start with a fresh grant, then the callback with the cookies a browser sends. */
async function linkAs(user, authorize) {
	const stepUpToken = await grant(user.id, user.token);
	const { res, location, binding } = await begin({ cookie: user.cookie, stepUpToken });
	assert.equal(res.status, 200);
	return finish(location, browser(user.cookie, binding), { authorize });
}

const loginStart = () => call(start.GET, new Request(`${ORIGIN}/api/auth/oidc/start`));
const redeem = (ticket, cookie) =>
	call(complete.POST, jsonRequest("/api/auth/oidc/complete", "POST", { ticket }, cookie ? { Cookie: cookie } : {}));

async function loginTicket(headers = {}, authorize) {
	const res = await loginStart();
	assert.equal(res.status, 302);
	const binding = cookieOf(res);
	const done = await finish(new URL(res.headers.get("location")), { ...headers, Cookie: [headers.Cookie, binding].filter(Boolean).join("; ") }, { authorize });
	return { done, binding, ticket: ticketOf(done) };
}

async function user(id) {
	return { id, ...(await signIn(id)) };
}

test("linking needs a session whose cookie is that session, and an oidc.link grant for it", async () => {
	setup();
	const u1 = await user("u1");
	const u1Other = await user("u1");
	const stepUpToken = await grant("u1", u1.token);
	const expect = async (label, response, status, code) => {
		assert.equal(response.status, status, label);
		assert.equal((await response.json()).code, code, label);
		assert.equal(attempts(), 0, label);
		assert.equal(spentGrants(), 0, `${label}: no grant is spent`);
	};
	const body = { purpose: "link", stepUpToken };
	await expect("no session", await linkStart({}, body), 401, "session_expired");
	await expect("Bearer token with no ep_session cookie", await linkStart({ Authorization: `Bearer ${u1.token}` }, body), 401, "session_expired");
	await expect(
		"Bearer of one session, cookie of another",
		await linkStart({ Authorization: `Bearer ${u1.token}`, Cookie: u1Other.cookie }, body),
		401,
		"session_expired",
	);
	await expect("no step-up token", await linkStart({ Cookie: u1.cookie }, { purpose: "link" }), 400, "invalid_request");
	await expect("purpose login", await linkStart({ Cookie: u1.cookie }, { purpose: "login", stepUpToken }), 400, "invalid_request");
	const passkeyAdd = await grant("u1", u1.token, "passkey.add");
	await expect("a grant for passkey.add", await linkStart({ Cookie: u1.cookie }, { purpose: "link", stepUpToken: passkeyAdd }), 401, "verification_required");
	const forOther = await grant("u1", u1Other.token);
	await expect("a grant minted for another session token", await linkStart({ Cookie: u1.cookie }, { purpose: "link", stepUpToken: forOther }), 401, "verification_required");
	await expect("cross-site", await linkStart({ Cookie: u1.cookie, "Sec-Fetch-Site": "cross-site" }, body), 403, "verification_failed");
	assert.equal(unspentGrants(), 3);
	assert.equal(identities().length, 0);
});

test("an IdP that is down answers 502 oidc_failed and the grant still spends afterwards", async () => {
	const provider = await startIdp();
	idpsToClose.push(provider);
	setup({ provider });
	const u1 = await user("u1");
	const stepUpToken = await grant("u1", u1.token);
	provider.state.down = true;
	const down = await linkStart({ Cookie: u1.cookie }, { purpose: "link", stepUpToken });
	assert.equal(down.status, 502);
	assert.equal((await down.json()).code, "oidc_failed");
	assert.equal(attempts(), 0);
	assert.equal(spentGrants(), 0);
	provider.state.down = false;
	const up = await linkStart({ Cookie: u1.cookie }, { purpose: "link", stepUpToken });
	assert.equal(up.status, 200);
	assert.equal(spentGrants(), 1);
	assert.equal(attempts(), 1);
});

test("a link start never takes the step-up token from a URL", async () => {
	setup();
	const u1 = await user("u1");
	const stepUpToken = await grant("u1", u1.token);
	const viaGet = await call(start.GET, new Request(`${ORIGIN}/api/auth/oidc/start?purpose=link&stepUpToken=${stepUpToken}`, { headers: { Cookie: u1.cookie } }));
	assert.equal(viaGet.status, 404);
	assert.equal(attempts(), 0);
	assert.equal(unspentGrants(), 1);

	const viaQuery = await call(
		start.POST,
		new Request(`${ORIGIN}/api/auth/oidc/start?stepUpToken=${stepUpToken}`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", Cookie: u1.cookie },
			body: "",
		}),
	);
	assert.equal(viaQuery.status, 400);
	assert.equal(attempts(), 0);
	assert.equal(unspentGrants(), 1);

	const request = jsonRequest("/api/auth/oidc/start", "POST", { purpose: "link", stepUpToken }, { Cookie: u1.cookie });
	assert.equal(new URL(request.url).search, "");
	const ok = await call(start.POST, request);
	assert.equal(ok.status, 200);
	const { url } = await ok.json();
	assert.ok(!url.includes(stepUpToken));
	assert.ok(!ok.headers.getSetCookie().join("\n").includes(stepUpToken));
	assert.equal(spentGrants(), 1);
});

test("a valid grant starts a link attempt bound to the user, and the callback links exactly that user", async () => {
	setup();
	const u1 = await user("u1");
	const u1Second = await user("u1");
	const sessionsBefore = sessionCount("u1");
	const stepUpToken = await grant("u1", u1.token);
	const { res, location, binding } = await begin({ cookie: u1.cookie, stepUpToken });
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.equal(location.origin + location.pathname, `${idp.issuer}/auth`);
	assert.ok(binding);
	const attempt = sqlite.prepare("SELECT purpose, user_id FROM oidc_attempts").get();
	assert.equal(attempt.purpose, "link");
	assert.equal(attempt.user_id, "u1");
	assert.equal(spentGrants(), 1, "the grant is spent when the attempt starts");

	// what a browser sends on the IdP's redirect: the cookies, cross-site, no Authorization
	const done = await finish(location, browser(u1.cookie, binding));
	assert.equal(done.status, 302);
	assert.equal(target(done), "/settings/security?oidc=linked");
	assert.deepEqual(identities(), [{ user_id: "u1", issuer: idp.issuer, subject: "kc-owner" }]);
	assert.deepEqual(globalThis.oidcRoute.audit, ["auth.oidc_linked:u1"]);
	assert.equal(sessionCount("u1"), sessionsBefore);
	assert.equal(count("SELECT count(*) AS n FROM auth_step_ups WHERE user_id = 'u1'"), 0);
	// both sessions still authenticate
	for (const session of [u1, u1Second]) {
		const status = await call(securityRoute.GET, new Request(`${ORIGIN}/api/settings/security`, { headers: { Cookie: session.cookie } }));
		assert.equal(status.status, 200);
	}
	// the grant cannot start a second link
	assert.equal((await linkStart({ Cookie: u1.cookie }, { purpose: "link", stepUpToken })).status, 401);
});

test("the session cookie stays SameSite=Lax", async () => {
	globalThis.oidcCookieSets = [];
	const response = await completeLogin({}, new Request(`${ORIGIN}/api/auth/oidc/complete`), "u1", {});
	assert.equal(response.status, 200);
	const session = globalThis.oidcCookieSets.find((entry) => entry.name === "ep_session");
	assert.ok(session);
	assert.equal(session.options.httpOnly, true);
	assert.equal(session.options.sameSite, "lax");
	assert.equal(session.options.path, "/");
});

test("the callback of a link attempt refuses another user's session and no session", async () => {
	setup();
	const u1 = await user("u1");
	const u2 = await user("u2");
	const cases = [
		["another user's cookie", (binding) => browser(u2.cookie, binding)],
		["no session cookie", (binding) => browser(binding)],
		["only a Bearer header", (binding) => ({ ...browser(binding), Authorization: `Bearer ${u1.token}` })],
	];
	for (const [label, headers] of cases) {
		const stepUpToken = await grant("u1", u1.token);
		const { res, location, binding } = await begin({ cookie: u1.cookie, stepUpToken });
		assert.equal(res.status, 200, label);
		const done = await finish(location, headers(binding));
		assert.equal(target(done), "/settings/security?oidc=error", label);
		assert.deepEqual(identities(), [], label);
		assert.deepEqual(globalThis.oidcRoute.audit, [], label);
	}
});

test("a second account cannot link a subject that is already linked, and one account links an issuer once", async () => {
	setup();
	const u1 = await user("u1");
	const u2 = await user("u2");
	assert.equal(target(await linkAs(u1)), "/settings/security?oidc=linked");
	assert.deepEqual(identities(), [{ user_id: "u1", issuer: idp.issuer, subject: "kc-owner" }]);

	// u2 links the subject u1 owns
	assert.equal(target(await linkAs(u2)), "/settings/security?oidc=error");
	assert.deepEqual(identities(), [{ user_id: "u1", issuer: idp.issuer, subject: "kc-owner" }]);

	// u1 links another subject at the same issuer
	assert.equal(target(await linkAs(u1, { claims: { sub: "kc-second" } })), "/settings/security?oidc=error");
	assert.deepEqual(identities(), [{ user_id: "u1", issuer: idp.issuer, subject: "kc-owner" }]);
	assert.deepEqual(globalThis.oidcRoute.audit, ["auth.oidc_linked:u1"]);
});

test("after a link the subject signs in through the login flow", async () => {
	setup();
	const u1 = await user("u1");
	assert.equal(target(await linkAs(u1)), "/settings/security?oidc=linked");
	const { done, binding, ticket } = await loginTicket();
	assert.equal(new URL(done.headers.get("location")).pathname, "/login");
	assert.ok(ticket);
	const ok = await redeem(ticket, binding);
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).token, "tok-u1");
	assert.deepEqual(globalThis.oidcRoute.logins.map((entry) => entry.userId), ["u1"]);
});

test("the login callback ignores the session entirely", async () => {
	setup({ linked: true });
	const u2 = await user("u2");
	for (const headers of [{ Cookie: u2.cookie }, { Authorization: `Bearer ${u2.token}` }]) {
		globalThis.oidcRoute.logins.length = 0;
		const { done, binding, ticket } = await loginTicket(headers);
		assert.equal(new URL(done.headers.get("location")).pathname, "/login");
		assert.ok(ticket);
		const ok = await redeem(ticket, binding);
		assert.equal(ok.status, 200);
		assert.equal((await ok.json()).token, "tok-u1");
		assert.deepEqual(globalThis.oidcRoute.logins.map((entry) => entry.userId), ["u1"]);
	}
});

test("unlinking needs an oidc.unlink grant, removes the identity, and signs the other sessions and keys out but keeps this one", async () => {
	setup({ linked: true });
	const u1 = await user("u1");
	const u1Other = await user("u1");
	const u2 = await user("u2");
	sqlite.exec(
		`INSERT INTO api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at) VALUES ('k1', 'legacy', 'u1', 'key', 'abcdef', 'h', '[]', 1), ('k2', 'legacy', 'u2', 'key', 'ghijkl', 'h', '[]', 1)`,
	);
	assert.equal(sessionCount("u1"), 2);

	// no grant, a forged grant and a grant for another action: refused, nothing changes
	const missing = await unlink({ Cookie: u1.cookie }, {});
	assert.equal(missing.status, 400);
	assert.equal((await missing.json()).code, "verification_required");
	const forged = await unlink({ Cookie: u1.cookie }, { stepUpToken: "sup-not-a-real-grant" });
	assert.equal(forged.status, 401);
	assert.equal((await forged.json()).code, "verification_required");
	const wrong = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.link") });
	assert.equal(wrong.status, 401);
	assert.equal(identities().length, 1);
	assert.equal(sessionCount("u1"), 2);
	assert.equal(count("SELECT count(*) AS n FROM api_keys"), 2);

	const ok = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.unlink") });
	assert.equal(ok.status, 200);
	assert.equal(ok.headers.get("cache-control"), "no-store");
	assert.deepEqual(await ok.json(), { ok: true });
	assert.deepEqual(identities(), []);
	assert.equal(sessionCount("u1"), 1);
	assert.equal(sessionCount("u2"), 1);
	const statusAs = (session) => call(securityRoute.GET, new Request(`${ORIGIN}/api/settings/security`, { headers: { Cookie: session.cookie } }));
	assert.deepEqual(sqlite.prepare("SELECT id FROM api_keys").all().map((row) => ({ ...row })), [{ id: "k2" }]);
	assert.deepEqual(globalThis.oidcRoute.audit, ["auth.oidc_unlinked:u1"]);
	// the current session and u2's still work; u1's other session does not
	assert.equal((await statusAs(u1)).status, 200);
	assert.equal((await statusAs(u2)).status, 200);
	assert.equal((await statusAs(u1Other)).status, 401);

	// nothing left to unlink
	const again = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.unlink") });
	assert.equal(again.status, 404);
	assert.equal((await again.json()).code, "invalid_request");
});

test("unlinking answers 401 for no session", async () => {
	setup({ linked: true });
	const res = await unlink({}, { stepUpToken: "sup-whatever-token" });
	assert.equal(res.status, 401);
	assert.equal((await res.json()).code, "session_expired");
	assert.equal(identities().length, 1);
});

test("with COWORKINC_PASSWORD_LOGIN off and no passkey, unlinking is refused before the grant is spent", async () => {
	setup({ linked: true, env: { COWORKINC_PASSWORD_LOGIN: "off" } });
	const u1 = await user("u1");
	const stepUpToken = await grant("u1", u1.token, "oidc.unlink");
	const refused = await unlink({ Cookie: u1.cookie }, { stepUpToken });
	assert.equal(refused.status, 409);
	assert.equal((await refused.json()).code, "last_method");
	assert.equal(identities().length, 1);
	assert.equal(unspentGrants(), 1);
	assert.equal(spentGrants(), 0);

	// a passkey makes it another sign-in method: the same grant now spends
	sqlite.exec(
		`INSERT INTO passkey_credentials (id, user_id, credential_id, credential_hash, public_key, device_type, name, created_at) VALUES ('p1', 'u1', 'c', 'ch', 'pk', 'singleDevice', 'Key', 1)`,
	);
	const ok = await unlink({ Cookie: u1.cookie }, { stepUpToken });
	assert.equal(ok.status, 200);
	assert.deepEqual(identities(), []);
	// spending the grant bumped the security version, so the same token is dead
	assert.equal((await unlink({ Cookie: u1.cookie }, { stepUpToken })).status, 401);
});

test("with the password sign-in on and no passkey, unlinking is allowed", async () => {
	setup({ linked: true });
	const u1 = await user("u1");
	const ok = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.unlink") });
	assert.equal(ok.status, 200);
	assert.deepEqual(identities(), []);
});

test("an account with neither a password nor a passkey cannot unlink, even with the password sign-in on", async () => {
	setup({ linked: true, u1Hash: "!sso-only" });
	const u1 = await user("u1");
	const refused = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.unlink") });
	assert.equal(refused.status, 409);
	assert.equal((await refused.json()).code, "last_method");
	assert.equal(identities().length, 1);
	assert.equal(unspentGrants(), 1);
});

test("with COWORKINC_OIDC_ISSUER unset DELETE /api/settings/oidc answers 404 and the security status has oidc: null", async () => {
	setup({ linked: true, env: { COWORKINC_OIDC_ISSUER: undefined } });
	const u1 = await user("u1");
	const res = await unlink({ Cookie: u1.cookie }, { stepUpToken: await grant("u1", u1.token, "oidc.unlink") });
	assert.equal(res.status, 404);
	assert.equal(identities().length, 1);
	assert.equal(unspentGrants(), 1);
	const status = await call(securityRoute.GET, new Request(`${ORIGIN}/api/settings/security`, { headers: { Cookie: u1.cookie } }));
	assert.equal((await status.json()).oidc, null);
});

const statusOf = async (cookie) => {
	const res = await call(securityRoute.GET, new Request(`${ORIGIN}/api/settings/security`, { headers: { Cookie: cookie } }));
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("cache-control"), "no-store");
	return res.json();
};

test("the security status reports OIDC state and a usable-password flag", async () => {
	// OIDC off
	setup({ env: { COWORKINC_OIDC_ISSUER: undefined } });
	let u1 = await user("u1");
	let status = await statusOf(u1.cookie);
	assert.equal(status.oidc, null);
	assert.equal(status.passwordSet, true);
	assert.equal(status.passwordLoginEnabled, true);

	// on, unlinked; the existing fields keep their shape
	setup();
	u1 = await user("u1");
	status = await statusOf(u1.cookie);
	assert.deepEqual(status.oidc, { label: "Acme ID", linked: false, linkedAt: null });
	assert.equal(status.passwordSet, true);
	assert.equal(status.passwordLoginEnabled, true);
	assert.equal(typeof status.requireSecondFactor, "boolean");
	assert.equal(typeof status.totpEnabled, "boolean");
	assert.equal(typeof status.recoveryCodesLeft, "number");
	assert.deepEqual(status.passkeys, []);

	// linked
	const linkedAt = Date.UTC(2026, 0, 2);
	sqlite.prepare("INSERT INTO user_identities (id, issuer, subject, user_id, created_at) VALUES ('i1', ?, 'kc-owner', 'u1', ?)").run(idp.issuer, linkedAt / 1000);
	status = await statusOf(u1.cookie);
	assert.deepEqual(status.oidc, { label: "Acme ID", linked: true, linkedAt: new Date(linkedAt).toISOString() });

	// COWORKINC_PASSWORD_LOGIN off: the password is not usable even though the hash is there
	setup({ linked: true, env: { COWORKINC_PASSWORD_LOGIN: "off" } });
	u1 = await user("u1");
	status = await statusOf(u1.cookie);
	assert.equal(status.passwordSet, false);
	assert.equal(status.passwordLoginEnabled, false);
	assert.equal(status.oidc.linked, true);

	// a passkey-only account has no password either way
	setup({ u1Hash: "!passkey-only" });
	u1 = await user("u1");
	status = await statusOf(u1.cookie);
	assert.equal(status.passwordSet, false);
	assert.equal(status.passwordLoginEnabled, true);
});
