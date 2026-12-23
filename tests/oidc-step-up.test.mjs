import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { loadFixture } from "./helpers/fixtures.mjs";
import { startIdp } from "./helpers/oidc-idp.mjs";

// Confirming "it is still you" with a new provider sign-in, on the real routes, sessions and grants.
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"next/headers":
		"export async function cookies(){const h=globalThis.stepUp.request?.headers.get('Cookie')??'';return {get(name){const m=h.match(new RegExp('(?:^|;\\\\s*)'+name+'=([^;]+)'));return m?{name,value:decodeURIComponent(m[1])}:undefined}}}",
	"@/db": "export function getDb(){return globalThis.stepUp.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.stepUp.env}",
	"@/lib/api/auth":
		"import {getCurrentUser} from '@/lib/auth/cookies';export async function requireSessionUser(env,request){const user=await getCurrentUser(env,request);return user?{user,error:null}:{user:null,error:Response.json({error:'Unauthorized'},{status:401})}}",
	"@/lib/auth/webauthn/config": "export function getPublicOrigin(env){return env.APP_URL}",
	"@/lib/auth/activity": "export async function recordAuthActivity(){}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(env,user,code){globalThis.stepUp.codes.push(code);return code==='123456'?'totp':null}",
	"@/lib/auth/login-response": "export async function completeLogin(env,request,userId){return Response.json({ok:true,userId})}",
};
const load = (name, entryPoint) => loadFixture({ name: `oidc-step-up-${name}`, entryPoint, mocks });
const fixtures = {
	start: await load("start", "src/app/api/auth/oidc/start/route.ts"),
	callback: await load("callback", "src/app/api/auth/oidc/callback/route.ts"),
	complete: await load("complete", "src/app/api/auth/oidc/complete/route.ts"),
	stepUp: await load("route", "src/app/api/auth/oidc/step-up/route.ts"),
	grants: await load("grants", "src/lib/auth/webauthn/grants.ts"),
	session: await load("session", "src/lib/auth/session.ts"),
};
const start = await fixtures.start.import();
const callbackRoute = await fixtures.callback.import();
const complete = await fixtures.complete.import();
const stepUpRoute = await fixtures.stepUp.import();
const { consumeStepUpGrant } = await fixtures.grants.import();
const { createSession } = await fixtures.session.import();

const ORIGIN = "https://mail.test";
let idp;
let sqlite;
before(async () => {
	idp = await startIdp();
});
after(async () => {
	sqlite?.close();
	delete globalThis.stepUp;
	for (const fixture of Object.values(fixtures)) fixture.dispose();
	await idp?.close();
});

const now = () => Math.floor(Date.now() / 1000);

function setup(env = {}) {
	sqlite?.close();
	const database = new DatabaseSync(":memory:");
	database.exec(schema);
	database.exec("PRAGMA foreign_keys = ON");
	const db = drizzle(async (sql, params, method) => {
		const query = database.prepare(sql);
		if (method === "run") {
			query.run(...params);
			return { rows: [] };
		}
		query.setReturnArrays(true);
		return { rows: query.all(...params) };
	});
	sqlite = database;
	globalThis.stepUp = {
		db,
		codes: [],
		request: null,
		env: { APP_URL: ORIGIN, COWORKINC_OIDC_ISSUER: idp.issuer, COWORKINC_OIDC_CLIENT_ID: idp.clientId, COWORKINC_OIDC_CLIENT_SECRET: idp.clientSecret, ...env },
	};
	// Neither account has a password: single sign-on is all they have.
	sqlite.exec(`
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES
			('u1', 'owner@mail.test', 'Owner', '!passkey-only', 'admin', 1), ('u2', 'hello@mail.test', 'Other', '!passkey-only', 'user', 1);
		INSERT INTO user_identities (id, issuer, subject, user_id, created_at) VALUES
			('i1', '${idp.issuer}', 'sub-1', 'u1', 1), ('i2', '${idp.issuer}', 'sub-2', 'u2', 1);
	`);
}

function call(handler, request) {
	globalThis.stepUp.request = request;
	return handler(request);
}
const post = (route, path, body, headers = {}) =>
	call(route.POST, new Request(`${ORIGIN}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers },
		body: JSON.stringify(body),
	}));
const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith("ep_oidc="))?.split(";")[0];

async function signIn(userId) {
	const token = await createSession(globalThis.stepUp.env, userId);
	return { token, cookie: `ep_session=${token}` };
}
async function begin(session) {
	const res = await post(start, "/api/auth/oidc/start", { purpose: "step_up" }, { Cookie: session.cookie });
	if (res.status !== 200) return { res };
	return { res, url: new URL((await res.json()).url), binding: cookieOf(res) };
}
async function finish(url, cookies, claims) {
	const { code, state } = await idp.authorize(url.href, { claims: { auth_time: now(), ...claims } });
	const back = new URL(`${ORIGIN}/api/auth/oidc/callback`);
	back.searchParams.set("code", code);
	back.searchParams.set("state", state);
	const res = await call(callbackRoute.GET, new Request(back, { headers: { Cookie: cookies.join("; "), "Sec-Fetch-Site": "cross-site" } }));
	const location = new URL(res.headers.get("location"));
	return { res, path: location.pathname, search: location.search, state, ...Object.fromEntries(new URLSearchParams(location.hash.slice(1))) };
}
/** The whole trip to the provider and back; `ticket` is what the browser would hold. */
async function confirm(session, claims) {
	const { url, binding } = await begin(session);
	return { ...(await finish(url, [session.cookie, binding], claims)), cookie: `${session.cookie}; ${binding}` };
}
const redeem = (ticket, cookie, body = {}) => post(stepUpRoute, "/api/auth/oidc/step-up", { ticket, action: "password.set", ...body }, { Cookie: cookie });
const refused = async (res, status, code) => {
	assert.equal(res.status, status);
	assert.equal((await res.json()).code, code);
};

test("a new provider sign-in gives one grant, for the action asked and this session only", async () => {
	setup();
	const u1 = await signIn("u1");
	const { url, binding, res } = await begin(u1);
	assert.equal(res.headers.get("cache-control"), "no-store");
	assert.equal(url.searchParams.get("prompt"), "login");
	assert.equal(url.searchParams.get("max_age"), "0");
	const done = await finish(url, [u1.cookie, binding], { sub: "sub-1" });
	assert.equal(done.path, "/sso-confirmed");
	assert.equal(done.search, "", "nothing travels in the query");
	assert.equal(done.flow, url.searchParams.get("state"));
	assert.ok(done.ticket);
	const cookie = `${u1.cookie}; ${binding}`;
	const answer = await redeem(done.ticket, cookie);
	assert.equal(answer.status, 200);
	const { stepUpToken } = await answer.json();
	const spend = (action, sessionToken = u1.token) => consumeStepUpGrant(globalThis.stepUp.env, { token: stepUpToken, userId: "u1", sessionToken, action });
	assert.ok(!(await spend("passkey.add")));
	assert.ok(!(await spend("password.set", (await signIn("u1")).token)));
	assert.ok(await spend("password.set"));
	await refused(await redeem(done.ticket, cookie), 401, "oidc_failed");
});

test("a provider that did not ask again proves nothing: auth_time missing, old or in the future", async () => {
	setup();
	const u1 = await signIn("u1");
	for (const auth_time of [undefined, now() - 120, now() + 600, "now"]) {
		const done = await confirm(u1, { sub: "sub-1", auth_time });
		assert.equal(done.error, "stale_login", String(auth_time));
		assert.equal(done.ticket, undefined);
		assert.equal(done.flow, done.state);
	}
});

test("another person's identity, even one linked to another account here, is refused", async () => {
	setup();
	const u1 = await signIn("u1");
	assert.equal((await confirm(u1, { sub: "sub-2" })).error, "other_identity");
	assert.equal((await confirm(u1, { sub: "nobody" })).error, "other_identity");
});

test("the callback needs the session that asked, and the browser that asked", async () => {
	setup();
	const u1 = await signIn("u1");
	const u2 = await signIn("u2");
	const first = await begin(u1);
	assert.equal((await finish(first.url, [u2.cookie, first.binding], { sub: "sub-1" })).error, "session");
	const second = await begin(u1);
	assert.equal((await finish(second.url, [second.binding], { sub: "sub-1" })).error, "session");
	const third = await begin(u1);
	const elsewhere = await finish(third.url, [u1.cookie], { sub: "sub-1" });
	assert.equal(elsewhere.path, "/login");
	assert.equal(elsewhere.ticket, undefined);
});

test("the ticket is bound to its user and browser, and never stands in for a sign-in ticket", async () => {
	setup();
	const u1 = await signIn("u1");
	const u2 = await signIn("u2");
	const one = await confirm(u1, { sub: "sub-1" });
	await refused(await redeem(one.ticket, u1.cookie), 401, "oidc_failed");
	const binding = one.cookie.split("; ")[1];
	const login = await post(complete, "/api/auth/oidc/complete", { ticket: one.ticket }, { Cookie: binding });
	await refused(login, 401, "oidc_failed");
	await refused(await redeem(one.ticket, `${u2.cookie}; ${binding}`), 401, "oidc_failed");
	await refused(await redeem(one.ticket, one.cookie), 401, "oidc_failed");

	// The other way round: a sign-in ticket gives no grant.
	const begun = await call(start.GET, new Request(`${ORIGIN}/api/auth/oidc/start`));
	const loginBinding = cookieOf(begun);
	const signedIn = await finish(new URL(begun.headers.get("location")), [loginBinding], { sub: "sub-1" });
	assert.ok(signedIn.oidc);
	await refused(await redeem(signedIn.oidc, `${u1.cookie}; ${loginBinding}`), 401, "oidc_failed");
});

test("two redemptions at once: one grant", async () => {
	setup();
	const u1 = await signIn("u1");
	const { ticket, cookie } = await confirm(u1, { sub: "sub-1" });
	const statuses = (await Promise.all([redeem(ticket, cookie), redeem(ticket, cookie)])).map((res) => res.status).sort();
	assert.deepEqual(statuses, [200, 401]);
});

test("a required second factor is still required, and a wrong code spends the ticket", async () => {
	setup();
	sqlite.exec("UPDATE users SET totp_enabled = 1, totp_secret = 's', require_second_factor = 1 WHERE id = 'u1'");
	const u1 = await signIn("u1");
	const wrong = await confirm(u1, { sub: "sub-1" });
	await refused(await redeem(wrong.ticket, wrong.cookie, { code: "000000" }), 401, "code_mismatch");
	await refused(await redeem(wrong.ticket, wrong.cookie, { code: "123456" }), 401, "oidc_failed");
	const missing = await confirm(u1, { sub: "sub-1" });
	await refused(await redeem(missing.ticket, missing.cookie), 401, "verification_required");
	const right = await confirm(u1, { sub: "sub-1" });
	assert.equal((await redeem(right.ticket, right.cookie, { code: "123456" })).status, 200);
	// Turning the authenticator off always takes one of its codes.
	sqlite.exec("UPDATE users SET require_second_factor = 0 WHERE id = 'u1'");
	const off = await confirm(u1, { sub: "sub-1" });
	await refused(await redeem(off.ticket, off.cookie, { action: "mfa.disable" }), 401, "verification_required");
});

test("admin actions stay with admins, and only they name a target", async () => {
	setup();
	const u2 = await signIn("u2");
	const user = await confirm(u2, { sub: "sub-2" });
	await refused(await redeem(user.ticket, user.cookie, { action: "admin.password_reset", targetUserId: "u1" }), 403, "verification_failed");
	await refused(await redeem(user.ticket, user.cookie, { targetUserId: "u1" }), 400, "invalid_request");
	await refused(await redeem(user.ticket, user.cookie, { action: "made.up" }), 400, "verification_required");
	assert.equal((await redeem(user.ticket, user.cookie)).status, 200, "refusals before the ticket do not spend it");
});

test("an account without a link cannot start, and a link removed on the way gives no grant", async () => {
	setup();
	const u1 = await signIn("u1");
	const { ticket, cookie } = await confirm(u1, { sub: "sub-1" });
	const { url, binding } = await begin(u1);
	sqlite.exec("DELETE FROM user_identities WHERE id = 'i1'");
	await refused(await redeem(ticket, cookie), 403, "verification_failed");
	assert.equal((await finish(url, [u1.cookie, binding], { sub: "sub-1" })).error, "other_identity");
	await refused((await begin(u1)).res, 403, "verification_failed");
});

test("no session, a foreign site, or single sign-on turned off", async () => {
	setup();
	const u1 = await signIn("u1");
	await refused(await post(start, "/api/auth/oidc/start", { purpose: "step_up" }), 401, "session_expired");
	await refused(await post(start, "/api/auth/oidc/start", { purpose: "step_up" }, { Cookie: u1.cookie, "Sec-Fetch-Site": "cross-site" }), 403, "verification_failed");
	const viaGet = await call(start.GET, new Request(`${ORIGIN}/api/auth/oidc/start?purpose=step_up`, { headers: { Cookie: u1.cookie } }));
	assert.equal(viaGet.status, 404);
	const { ticket, cookie } = await confirm(u1, { sub: "sub-1" });
	await refused(await post(stepUpRoute, "/api/auth/oidc/step-up", { ticket, action: "password.set" }, { Cookie: cookie, "Sec-Fetch-Site": "cross-site" }), 401, "session_expired");
	delete globalThis.stepUp.env.COWORKINC_OIDC_ISSUER;
	assert.equal((await redeem(ticket, cookie)).status, 404);
});

test("it works with password sign-in turned off", async () => {
	setup({ COWORKINC_PASSWORD_LOGIN: "off" });
	const u1 = await signIn("u1");
	const { ticket, cookie } = await confirm(u1, { sub: "sub-1" });
	assert.equal((await redeem(ticket, cookie, { action: "app_password.create" })).status, 200);
});
