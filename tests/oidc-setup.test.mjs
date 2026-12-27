import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test, { after, before } from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { loadFixture } from "./helpers/fixtures.mjs";
import { startIdp } from "./helpers/oidc-idp.mjs";

const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(){return globalThis.oidcSetup.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.oidcSetup.env}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return null}\nexport async function requireUser(){const u=globalThis.oidcSetup.admin;if(!u)throw new Error('no');return u}",
	"@/lib/auth/webauthn/config": "export function getPublicOrigin(env){return env.APP_URL}",
	"@/lib/auth/webauthn/grants": "export async function bumpSecurityVersion(){}",
	"@/lib/auth/activity": "export async function recordAuthActivity(env,input){globalThis.oidcSetup.audit.push(input.action+':'+input.userId)}",
	"@/lib/branding/service": "export async function getBranding(){return {appName:'Mailflare'}}",
	"@/lib/email/system-mail": "export async function sendSystemEmail(env,input){globalThis.oidcSetup.mail.push(input);return !globalThis.oidcSetup.noSender}",
	"@/lib/i18n/server": "export async function getServerTranslator(){return (key,vars)=>vars?key+JSON.stringify(vars):key}",
};

const startFixture = await loadFixture({ name: "oidc-setup-start", entryPoint: "src/app/api/auth/oidc/setup/start/route.ts", mocks });
const callbackFixture = await loadFixture({ name: "oidc-setup-callback", entryPoint: "src/app/api/auth/oidc/callback/route.ts", mocks });
const adminFixture = await loadFixture({ name: "oidc-setup-admin", entryPoint: "src/app/api/admin/sso-setup/route.ts", mocks });
const start = await startFixture.import();
const callbackRoute = await callbackFixture.import();
const admin = await adminFixture.import();

const ORIGIN = "https://mail.test";
let idp;
let sqlite;

before(async () => {
	idp = await startIdp();
});
after(async () => {
	sqlite?.close();
	delete globalThis.oidcSetup;
	for (const fixture of [startFixture, callbackFixture, adminFixture]) fixture.dispose();
	await idp?.close();
});

function setup({ env = {}, adminUser = { id: "u1", role: "admin", isPrimaryAdmin: true, canManageUsers: true } } = {}) {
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
	globalThis.oidcSetup = {
		db,
		audit: [],
		mail: [],
		admin: adminUser,
		env: {
			APP_URL: ORIGIN,
			COWORKINC_OIDC_ISSUER: idp.issuer,
			COWORKINC_OIDC_CLIENT_ID: idp.clientId,
			COWORKINC_OIDC_CLIENT_SECRET: idp.clientSecret,
			COWORKINC_OIDC_LABEL: "Acme ID",
			COWORKINC_PASSWORD_LOGIN: "off",
			...env,
		},
	};
	database.exec(
		`INSERT INTO users (id, email, name, password_hash, role, created_at, reset_email) VALUES
		('u1', 'owner@mail.test', 'Owner', 'x', 'admin', 1, NULL),
		('u2', 'new@mail.test', 'New', '!passkey-only', 'user', 1, 'new.person@home.test'),
		('u3', 'nomail@mail.test', 'No Mail', '!passkey-only', 'user', 1, NULL)`,
	);
	database.prepare("INSERT INTO user_identities (id, issuer, subject, user_id, created_at) VALUES ('i1', ?, 'kc-owner', 'u1', 1)").run(idp.issuer);
}

const post = (route, body, extra = {}) =>
	route.POST(
		new Request(`${ORIGIN}/api/x`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", Origin: ORIGIN, ...extra },
			body: JSON.stringify(body),
		}),
	);
const tokenOf = (link) => link.split("#")[1];
const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith("ep_oidc="))?.split(";")[0];
const count = (sql) => sqlite.prepare(sql).get().n;

async function makeLink(userId) {
	const res = await post(admin, { userIds: [userId], mode: "link" });
	assert.equal(res.status, 200);
	return (await res.json()).links[0].link;
}

async function finishSetup(token, claims = {}) {
	const started = await post(start, { token });
	assert.equal(started.status, 200);
	const cookie = cookieOf(started);
	const { url } = await started.json();
	const { code, state } = await idp.authorize(url, { claims });
	const callbackUrl = new URL(`${ORIGIN}/api/auth/oidc/callback`);
	callbackUrl.searchParams.set("state", state);
	callbackUrl.searchParams.set("code", code);
	return callbackRoute.GET(new Request(callbackUrl, { headers: { Cookie: cookie, "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" } }));
}

test("the admin list holds only accounts with no identity at this issuer", async () => {
	setup();
	const res = await admin.GET(new Request(`${ORIGIN}/api/admin/sso-setup`));
	const data = await res.json();
	assert.equal(data.enabled, true);
	assert.equal(data.label, "Acme ID");
	assert.equal(data.passwordLoginEnabled, false);
	assert.deepEqual(data.users.map((user) => user.id).sort(), ["u2", "u3"]);
	assert.deepEqual(data.linkedUserIds, ["u1"], "the linked accounts, for the green check");
});

test("the admin routes answer 403 to a non-admin, and the list is empty with single sign-on off", async () => {
	setup({ adminUser: null });
	assert.equal((await admin.GET(new Request(`${ORIGIN}/api/admin/sso-setup`))).status, 403);
	assert.equal((await post(admin, { userIds: ["u2"], mode: "link" })).status, 403);
	setup({ env: { COWORKINC_OIDC_ISSUER: "" } });
	const off = await (await admin.GET(new Request(`${ORIGIN}/api/admin/sso-setup`))).json();
	assert.deepEqual({ enabled: off.enabled, users: off.users }, { enabled: false, users: [] });
	assert.equal((await post(admin, { userIds: ["u2"], mode: "link" })).status, 409);
});

test("emailing sends each recovery address its own link, reports the account with none, and stores only a hash", async () => {
	setup();
	const res = await post(admin, { userIds: ["u2", "u3"], mode: "email" });
	assert.equal(res.status, 200);
	const { results } = await res.json();
	assert.deepEqual(results.map((r) => [r.userId, r.status]).sort(), [["u2", "sent"], ["u3", "no_recovery_email"]]);
	const mail = globalThis.oidcSetup.mail;
	assert.equal(mail.length, 1);
	assert.equal(mail[0].to, "new.person@home.test");
	const link = mail[0].text.match(/https:\/\/mail\.test\/sso-setup#(\S+)/)?.[1];
	assert.ok(link?.startsWith("oss_"), "the link carries its token in the fragment");
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup_link' AND state_hash = '" + link + "'"), 0, "the token itself is never stored");
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup_link'"), 1);
});

test("with no sender nothing is claimed as sent; without APP_URL on the self-hosted server no link is made", async () => {
	setup();
	globalThis.oidcSetup.noSender = true;
	const { results } = await (await post(admin, { userIds: ["u2"], mode: "email" })).json();
	assert.equal(results[0].status, "no_sender");
	setup({ env: { APP_URL: "", MAILFLARE_RUNTIME: "node" } });
	const refused = await post(admin, { userIds: ["u2"], mode: "link" });
	assert.equal(refused.status, 409);
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts"), 0);
});

test("a new link replaces the older one for that account", async () => {
	setup();
	const first = tokenOf(await makeLink("u2"));
	const second = tokenOf(await makeLink("u2"));
	assert.equal((await post(start, { token: first })).status, 410);
	assert.equal((await post(start, { token: second })).status, 200);
});

test("opening the link and signing in at the provider links that identity to the account and hands over a login ticket", async () => {
	setup();
	const token = tokenOf(await makeLink("u2"));
	const res = await finishSetup(token, { sub: "kc-new" });
	assert.equal(res.status, 302);
	assert.match(res.headers.get("location"), /^https:\/\/mail\.test\/login#oidc=oit_/);
	const identity = sqlite.prepare("SELECT user_id FROM user_identities WHERE subject = 'kc-new'").get();
	assert.equal(identity?.user_id, "u2");
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup_link'"), 0, "the link is spent");
	assert.deepEqual(globalThis.oidcSetup.audit, ["auth.oidc_linked:u2"]);
	assert.equal((await post(start, { token })).status, 410, "the same link cannot start again");
	const list = await (await admin.GET(new Request(`${ORIGIN}/api/admin/sso-setup`))).json();
	assert.deepEqual(list.users.map((user) => user.id), ["u3"], "the account leaves the No SSO list");
});

test("an identity already linked to another account is refused and links nothing", async () => {
	setup();
	const token = tokenOf(await makeLink("u2"));
	const res = await finishSetup(token, { sub: "kc-owner" });
	assert.match(res.headers.get("location"), /reason=conflict/);
	assert.equal(count("SELECT count(*) AS n FROM user_identities WHERE user_id = 'u2'"), 0);
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup_link'"), 1, "the link stays usable after a refused attempt");
});

test("unknown, expired, malformed and disabled-account links are refused with 410 or 400", async () => {
	setup();
	assert.equal((await post(start, { token: "oss_doesnotexist12345" })).status, 410);
	assert.equal((await post(start, { token: "x" })).status, 400);
	assert.equal((await post(start, {})).status, 400);
	const token = tokenOf(await makeLink("u2"));
	sqlite.exec("UPDATE oidc_attempts SET expires_at = 1 WHERE purpose = 'setup_link'");
	assert.equal((await post(start, { token })).status, 410);
	const fresh = tokenOf(await makeLink("u2"));
	sqlite.exec("UPDATE users SET disabled = 1 WHERE id = 'u2'");
	assert.equal((await post(start, { token: fresh })).status, 410);
});

test("start answers 404 with single sign-on off and refuses a foreign browser origin", async () => {
	setup();
	const token = tokenOf(await makeLink("u2"));
	assert.equal((await post(start, { token }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
	setup({ env: { COWORKINC_OIDC_ISSUER: "" } });
	assert.equal((await post(start, { token })).status, 404);
});

test("a setup link cannot be used for a plain login attempt: the callback of a login finds no identity", async () => {
	setup();
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup'"), 0);
	const token = tokenOf(await makeLink("u3"));
	await post(start, { token });
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'setup'"), 1);
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'login'"), 0);
});

test("an admin who may not manage users gets 403 from both routes", async () => {
	setup({ adminUser: { id: "u1", role: "admin", isPrimaryAdmin: false, canManageUsers: false } });
	assert.equal((await admin.GET(new Request(`${ORIGIN}/api/admin/sso-setup`))).status, 403);
	assert.equal((await post(admin, { userIds: ["u2"], mode: "email" })).status, 403);
	assert.equal(globalThis.oidcSetup.mail.length, 0);
});
