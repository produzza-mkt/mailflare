import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { installSqlite, loadFixture } from "./helpers/fixtures.mjs";

const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");
const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(){return globalThis.phoneLink.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.phoneLink.env}",
	"@/lib/api/auth": "export async function requireSessionUser(){return {user:{id:'u1',securityVersion:0},error:null}}",
	"@/lib/auth/activity": "export async function recordAuthActivity(env,input){globalThis.phoneLink.audit.push(input.action)}",
	"@/lib/auth/login-response": "export async function completeLogin(env,request,userId,options){globalThis.phoneLink.logins.push(userId);globalThis.phoneLink.audit.push(options.activity);return Response.json({ok:true})}",
};
const load = (name, entryPoint) => loadFixture({ name: `phone-link-${name}`, entryPoint, mocks });
const fixtures = await Promise.all([
	load("create", "src/app/api/auth/phone-link/route.ts"),
	load("redeem", "src/app/api/auth/phone-link/redeem/route.ts"),
	load("grants", "src/lib/auth/webauthn/grants.ts"),
	load("challenge", "src/lib/auth/login-challenge.ts"),
	load("session", "src/lib/auth/session.ts"),
]);
const [create, redeemRoute, { createStepUpGrant }, challenge, { deleteUserSessions, hashSessionToken }] = await Promise.all(fixtures.map((fixture) => fixture.import()));
let sqlite;
after(() => { sqlite?.close(); delete globalThis.phoneLink; for (const fixture of fixtures) fixture.dispose(); });

async function setup() {
	sqlite?.close();
	sqlite = installSqlite("phoneLink", { schema, extra: { env: { APP_URL: "https://mail.test/" }, audit: [], logins: [] } });
	sqlite.exec("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'u1@one.test', 'U', 'x', 'user', 1)");
	for (const [id, user] of [["session-1", "u1"], ["session-2", "u1"], ["session-3", "u2"]]) {
		sqlite.prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, 9999999999999, 1)").run(id, user, await hashSessionToken(id));
	}
}
const call = (handler, method, body, headers = { "Sec-Fetch-Site": "same-origin" }) =>
	handler(new Request("https://mail.test/api/auth/phone-link", { method, headers: { "Content-Type": "application/json", Cookie: "ep_session=session-1", ...headers }, body: body && JSON.stringify(body) }));
const grant = (action = "phone_link.create") => createStepUpGrant({}, { userId: "u1", sessionToken: "session-1", action, expectedActorSecurityVersion: 0 });
const redeem = (body, headers) => call(redeemRoute.POST, "POST", body, headers);
async function link() {
	const response = await call(create.POST, "POST", { stepUpToken: await grant() });
	assert.equal(response.status, 200);
	return new URL((await response.json()).url);
}

test("creating a link needs a grant for exactly this action, from this site", async () => {
	await setup();
	assert.equal((await call(create.POST, "POST", {})).status, 400);
	assert.equal((await call(create.POST, "POST", { stepUpToken: await grant("app_password.create") })).status, 401);
	assert.equal((await call(create.POST, "POST", { stepUpToken: await grant() }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	assert.equal(sqlite.prepare("SELECT count(*) AS n FROM login_challenges").get().n, 0);
});

test("the code travels in the fragment and only its hash is stored", async () => {
	await setup();
	const url = await link();
	assert.equal(url.origin + url.pathname + url.search, "https://mail.test/phone");
	const row = sqlite.prepare("SELECT * FROM login_challenges").get();
	assert.ok(url.hash.length > 20 && !JSON.stringify(row).includes(url.hash.slice(1)));
	const minutes = (Number(row.expires_at) * (row.expires_at < 1e12 ? 1000 : 1) - Date.now()) / 60_000;
	assert.ok(minutes > 4 && minutes <= 5.1, String(minutes));
});

test("looking does not spend the code, confirming signs in once", async () => {
	await setup();
	const token = (await link()).hash.slice(1);
	assert.deepEqual(await (await redeem({ token })).json(), { email: "u1@one.test" });
	assert.deepEqual(globalThis.phoneLink.logins, []);
	const both = await Promise.all([redeem({ token, confirm: true }), redeem({ token, confirm: true })]);
	assert.deepEqual(both.map((response) => response.status).sort(), [200, 401]);
	assert.deepEqual(globalThis.phoneLink.logins, ["u1"]);
	assert.equal((await redeem({ token })).status, 401);
});

test("an expired code, another site and a disabled account are refused", async () => {
	await setup();
	const token = (await link()).hash.slice(1);
	assert.equal((await redeem({ token, confirm: true }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	sqlite.exec("UPDATE users SET disabled = 1");
	assert.equal((await redeem({ token, confirm: true })).status, 403);
	sqlite.exec("UPDATE users SET disabled = 0; UPDATE login_challenges SET expires_at = 1");
	assert.equal((await redeem({ token, confirm: true })).status, 401);
	assert.deepEqual(globalThis.phoneLink.logins, []);
});

test("a second-factor challenge is never a phone link, nor the other way round", async () => {
	await setup();
	const mfa = await challenge.createLoginChallenge({}, "u1");
	assert.equal((await redeem({ token: mfa, confirm: true })).status, 401);
	assert.equal(await challenge.getLoginChallengeUserId({}, mfa), "u1");
	const phone = (await link()).hash.slice(1);
	assert.equal(await challenge.getLoginChallengeUserId({}, phone), null);
	assert.equal(await challenge.getLoginChallengeUserId({}, `phone:${phone}`), null);
	assert.deepEqual(globalThis.phoneLink.logins, []);
});

test("a new code, signing out the others and a password change each end the code shown before", async () => {
	await setup();
	const first = (await link()).hash.slice(1);
	const second = (await link()).hash.slice(1);
	assert.equal((await redeem({ token: first })).status, 401);
	assert.equal((await call(create.DELETE, "DELETE")).status, 200);
	assert.equal((await redeem({ token: second, confirm: true })).status, 401);
	const third = (await link()).hash.slice(1);
	await deleteUserSessions({}, "u1", "session-1");
	assert.equal((await redeem({ token: third, confirm: true })).status, 401);
	assert.deepEqual(globalThis.phoneLink.logins, []);
});

test("without APP_URL no code is made and the proof is kept", async () => {
	await setup();
	const stepUpToken = await grant();
	globalThis.phoneLink.env.APP_URL = "";
	assert.equal((await call(create.POST, "POST", { stepUpToken })).status, 409);
	globalThis.phoneLink.env.APP_URL = "https://mail.test";
	assert.equal((await call(create.POST, "POST", { stepUpToken })).status, 200);
});

test("signing out other devices keeps this session and other people's", async () => {
	await setup();
	for (const [id, kind] of [["key-app", "app"], ["key-device", "device"]]) {
		sqlite.prepare("INSERT INTO api_keys (id, user_id, kind, name, prefix, key_hash, scopes, created_at) VALUES (?, 'u1', ?, 'k', ?, 'h', '[]', 1)").run(id, kind, id);
	}
	assert.equal((await call(create.DELETE, "DELETE")).status, 200);
	assert.deepEqual(sqlite.prepare("SELECT id FROM api_keys").all().map((row) => row.id), ["key-app"]);
	assert.deepEqual(sqlite.prepare("SELECT id FROM sessions ORDER BY id").all().map((row) => row.id), ["session-1", "session-3"]);
});
