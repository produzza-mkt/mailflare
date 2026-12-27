import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import bcrypt from "bcryptjs";
import { installSqlite, loadFixture } from "./helpers/fixtures.mjs";

const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");
const PASSWORD = "correct horse";
const HASH = bcrypt.hashSync(PASSWORD, 4);

const S = "globalThis.pwPolicy";
const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	// Under "off" every query must be unreachable: getDb itself throws.
	"@/db": `export function getDb(){const s=${S};if(s.dbThrows)throw new Error('database touched');return s.db}`,
	"@/lib/cloudflare": `export function getEnv(){return ${S}.env}`,
	"@/lib/api/auth": `export async function requireSessionUser(){const s=${S};s.consulted++;return {user:s.user,error:null}}`,
	"@/lib/auth/cookies": `export async function requireUser(){${S}.consulted++;return ${S}.user}`,
	"@/lib/auth/session": `export function getSessionTokenFromRequestHeaders(){return 'session-1'} export async function hashSessionToken(t){return 'hash-'+t} export async function deleteUserSessions(){}`,
	"@/lib/auth/login-response": `export async function completeLogin(env,request,userId){${S}.logins.push({userId});return Response.json({ok:true,token:'tok'})}`,
	"@/lib/auth/activity": `export async function recordAuthActivity(env,input){${S}.audit.push(input.action)}`,
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true} export async function allowDeviceLoginAttempt(){return true}",
	"@/lib/auth/turnstile": "export async function verifyTurnstileToken(){return true}",
	"@/lib/auth/password-reset": `export async function requestPasswordReset(env,email){${S}.resets.push({request:email})} export async function completePasswordReset(env,token){${S}.resets.push({confirm:token});return {ok:true}}`,
	"@/lib/i18n/server": "export async function getServerTranslator(){return (k)=>k}",
};

const load = (name, entryPoint, extra = {}) => loadFixture({ name, entryPoint, mocks: { ...mocks, ...extra } });
const fixtures = {
	login: await load("pwp-login", "src/app/api/auth/login/route.ts", { "@/lib/auth/origin": "export function isForeignBrowserRequest(r){return r.headers.get('sec-fetch-site')==='cross-site'}" }),
	device: await load("pwp-device", "src/app/api/auth/device/route.ts"),
	stepUp: await load("pwp-step-up", "src/app/api/auth/step-up/route.ts"),
	settings: await load("pwp-settings", "src/app/api/settings/password/route.ts"),
	resetRequest: await load("pwp-reset-request", "src/app/api/auth/password-reset/request/route.ts"),
	resetConfirm: await load("pwp-reset-confirm", "src/app/api/auth/password-reset/confirm/route.ts"),
	authorize: await load("pwp-authorize", "src/lib/auth/webauthn/authorize.ts"),
	grants: await load("pwp-grants", "src/lib/auth/webauthn/grants.ts"),
	passkey: await load("pwp-passkey", "src/app/api/settings/passkeys/[id]/route.ts"),
};
const login = (await fixtures.login.import()).POST;
const device = (await fixtures.device.import()).POST;
const stepUp = (await fixtures.stepUp.import()).POST;
const settings = await fixtures.settings.import();
const resetRequest = (await fixtures.resetRequest.import()).POST;
const resetConfirm = (await fixtures.resetConfirm.import()).POST;
const { authorizeSecurityChange } = await fixtures.authorize.import();
const { consumeStepUpGrant, createStepUpGrant } = await fixtures.grants.import();
const passkeyRoute = await fixtures.passkey.import();

let sqlite;
after(() => {
	sqlite?.close();
	delete globalThis.pwPolicy;
	for (const fixture of Object.values(fixtures)) fixture.dispose();
});

const sessionUser = { id: "u1", email: "u1@one.test", role: "user", passwordHash: HASH, requireSecondFactor: false, totpEnabled: false, totpSecret: null, securityVersion: 0 };

function setup(env, { dbThrows = false, passkey = false } = {}) {
	sqlite?.close();
	sqlite = installSqlite("pwPolicy", { schema, extra: { env, dbThrows, user: { ...sessionUser }, consulted: 0, logins: [], audit: [], resets: [] } });
	sqlite.prepare("INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'u1@one.test', 'U', ?, 'user', 1)").run(HASH);
	if (passkey) {
		sqlite.exec("INSERT INTO passkey_credentials (id, user_id, credential_id, credential_hash, public_key, device_type, name, created_at) VALUES ('p1', 'u1', 'c1', 'h1', 'k', 'singleDevice', 'Key', 1)");
	}
}

const json = (url, method, body) => new Request(`https://mail.test${url}`, { method, headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" }, body: JSON.stringify(body) });
const grant = (action) => createStepUpGrant({}, { userId: "u1", sessionToken: "session-1", action, expectedActorSecurityVersion: 0 });

// [name, call(password)]: `password` is the one the request carries.
const ROUTES = [
	["POST /api/auth/login", (password) => login(json("/api/auth/login", "POST", { email: "u1@one.test", password }))],
	["POST /api/auth/device", (password) => device(json("/api/auth/device", "POST", { email: "u1@one.test", password, deviceName: "Phone" }))],
	["POST /api/auth/step-up", (password) => stepUp(json("/api/auth/step-up", "POST", { password, action: "passkey.add" }))],
	["PATCH /api/settings/password", (password) => settings.PATCH(json("/api/settings/password", "PATCH", { currentPassword: password, newPassword: "a brand new pass" }))],
	["POST /api/auth/password-reset/request", () => resetRequest(json("/api/auth/password-reset/request", "POST", { email: "u1@one.test" }))],
	["POST /api/auth/password-reset/confirm", () => resetConfirm(json("/api/auth/password-reset/confirm", "POST", { token: "reset-token-1", password: "a brand new pass" }))],
];

for (const [route, call] of ROUTES) {
	test(`${route} refuses with 403 password_login_disabled when COWORKINC_PASSWORD_LOGIN is off, before touching the database`, async () => {
		for (const value of ["off", " OFF "]) {
			setup({ COWORKINC_PASSWORD_LOGIN: value, APP_URL: "https://mail.test" }, { dbThrows: true });
			const response = await call(PASSWORD);
			assert.equal(response.status, 403, value);
			const body = await response.json();
			if (route === "POST /api/auth/device") assert.equal(body.error, "Password sign-in is turned off");
			else assert.equal(body.code, "password_login_disabled");
			const s = globalThis.pwPolicy;
			assert.equal(s.consulted, 0, "no session or user lookup");
			assert.deepEqual([s.logins, s.audit, s.resets], [[], [], []]);
		}
	});

	for (const env of [{}, { COWORKINC_PASSWORD_LOGIN: "on" }]) {
		test(`${route} is unchanged when COWORKINC_PASSWORD_LOGIN is ${JSON.stringify(env.COWORKINC_PASSWORD_LOGIN ?? null)}`, async () => {
			setup({ ...env, APP_URL: "https://mail.test" });
			const response = await call(PASSWORD);
			assert.equal(response.status, 200);
			const body = await response.json();
			const s = globalThis.pwPolicy;
			if (route === "POST /api/auth/login") assert.deepEqual(s.logins, [{ userId: "u1" }]);
			if (route === "POST /api/auth/device") assert.equal(typeof body.key, "string");
			if (route === "POST /api/auth/step-up") assert.match(body.stepUpToken, /^sup/);
			if (route === "PATCH /api/settings/password") {
				assert.equal(body.ok, true);
				assert.notEqual(sqlite.prepare("SELECT password_hash FROM users WHERE id = 'u1'").get().password_hash, HASH);
			}
			if (route === "POST /api/auth/password-reset/request") assert.deepEqual(s.resets, [{ request: "u1@one.test" }]);
			if (route === "POST /api/auth/password-reset/confirm") assert.deepEqual(s.resets, [{ confirm: "reset-token-1" }]);
		});
	}
}

test("login and step-up still reject a wrong password with the unchanged code when COWORKINC_PASSWORD_LOGIN is unset", async () => {
	setup({});
	const bad = await login(json("/api/auth/login", "POST", { email: "u1@one.test", password: "wrong" }));
	assert.equal(bad.status, 401);
	assert.equal((await bad.json()).code, "invalid_credentials");
	assert.deepEqual(globalThis.pwPolicy.logins, []);
	const badStep = await stepUp(json("/api/auth/step-up", "POST", { password: "wrong", action: "passkey.add" }));
	assert.equal(badStep.status, 400);
	assert.equal((await badStep.json()).code, "password_incorrect");
});

test("the device challengeToken branch is not refused by the password guard under off", async () => {
	setup({ COWORKINC_PASSWORD_LOGIN: "off" });
	const response = await device(json("/api/auth/device", "POST", { challengeToken: "expired-challenge", code: "123456", deviceName: "Phone" }));
	assert.notEqual((await response.json()).error, "Password sign-in is turned off");
});

test("authorizeSecurityChange: the password path is refused under off, a step-up grant still works", async () => {
	setup({});
	const user = { ...sessionUser };
	const input = { password: PASSWORD };
	assert.equal(await authorizeSecurityChange({}, user, "session-1", input, "passkey.add"), true);
	assert.equal(await authorizeSecurityChange({ COWORKINC_PASSWORD_LOGIN: "on" }, user, "session-1", input, "passkey.add"), true);
	assert.equal(await authorizeSecurityChange({ COWORKINC_PASSWORD_LOGIN: "off" }, user, "session-1", input, "passkey.add"), false);
	assert.equal(await authorizeSecurityChange({ COWORKINC_PASSWORD_LOGIN: "off" }, user, "session-1", { ...input, code: "123456" }, "passkey.add", { requireCode: true }), false);
	const stepUpToken = await grant("passkey.add");
	assert.equal(await authorizeSecurityChange({ COWORKINC_PASSWORD_LOGIN: "off" }, user, "session-1", { stepUpToken }, "passkey.add"), true);
	assert.equal(await authorizeSecurityChange({ COWORKINC_PASSWORD_LOGIN: "off" }, user, "session-1", { stepUpToken }, "passkey.add"), false, "a grant is single use");
});

test("removing a password is still possible under off", async () => {
	setup({ COWORKINC_PASSWORD_LOGIN: "off" }, { passkey: true });
	const stepUpToken = await grant("password.remove");
	const response = await settings.DELETE(json("/api/settings/password", "DELETE", { stepUpToken }));
	assert.equal(response.status, 200);
	assert.notEqual(sqlite.prepare("SELECT password_hash FROM users WHERE id = 'u1'").get().password_hash, HASH);
});

const removePasskey = (stepUpToken) =>
	passkeyRoute.DELETE(json("/api/settings/passkeys/p1", "DELETE", { stepUpToken }), { params: Promise.resolve({ id: "p1" }) });
const passkeyCount = () => sqlite.prepare("SELECT COUNT(*) AS n FROM passkey_credentials WHERE user_id = 'u1'").get().n;

test("DELETE /api/settings/passkeys/[id]: under off a stored password is no way in, so the last passkey stays and the grant is kept", async () => {
	for (const value of ["off", " OFF "]) {
		setup({ COWORKINC_PASSWORD_LOGIN: value }, { passkey: true });
		const stepUpToken = await grant("passkey.remove");
		const response = await removePasskey(stepUpToken);
		assert.equal(response.status, 409, value);
		assert.equal((await response.json()).code, "last_method");
		assert.equal(passkeyCount(), 1);
		assert.deepEqual(globalThis.pwPolicy.audit, []);
		const unspent = await consumeStepUpGrant({}, { token: stepUpToken, userId: "u1", sessionToken: "session-1", action: "passkey.remove" });
		assert.equal(unspent, true, "the grant was not spent");
	}
});

for (const env of [{}, { COWORKINC_PASSWORD_LOGIN: "on" }]) {
	test(`DELETE /api/settings/passkeys/[id] still removes the last passkey of an account with a password when COWORKINC_PASSWORD_LOGIN is ${JSON.stringify(env.COWORKINC_PASSWORD_LOGIN ?? null)}`, async () => {
		setup(env, { passkey: true });
		const response = await removePasskey(await grant("passkey.remove"));
		assert.equal(response.status, 200);
		assert.equal(passkeyCount(), 0);
		assert.deepEqual(globalThis.pwPolicy.audit, ["auth.passkey_removed"]);
	});
}

test("DELETE /api/settings/passkeys/[id] under off removes one of two passkeys", async () => {
	setup({ COWORKINC_PASSWORD_LOGIN: "off" }, { passkey: true });
	sqlite.exec("INSERT INTO passkey_credentials (id, user_id, credential_id, credential_hash, public_key, device_type, name, created_at) VALUES ('p2', 'u1', 'c2', 'h2', 'k', 'singleDevice', 'Key 2', 2)");
	const response = await removePasskey(await grant("passkey.remove"));
	assert.equal(response.status, 200);
	assert.deepEqual(sqlite.prepare("SELECT id FROM passkey_credentials WHERE user_id = 'u1'").all().map((row) => row.id), ["p2"]);
});
