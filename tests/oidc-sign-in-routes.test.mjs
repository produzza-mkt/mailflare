import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { inspect } from "node:util";
import test, { after, before } from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import { loadFixture } from "./helpers/fixtures.mjs";
import { startIdp } from "./helpers/oidc-idp.mjs";

const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = OFF;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/server": "export const NextResponse={json:(data,init)=>Response.json(data,init)};",
	"@/db": "export function getDb(){return globalThis.oidcRoute.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.oidcRoute.env}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.oidcRoute.user}",
	"@/lib/auth/webauthn/config": "export function getPublicOrigin(env){return env.APP_URL}",
	"@/lib/auth/activity": "export async function recordAuthActivity(env,input){globalThis.oidcRoute.audit.push(input.action+':'+input.userId)}",
	"@/lib/auth/login-response":
		"export async function completeLogin(env,request,userId,options){globalThis.oidcRoute.logins.push({userId,options});return Response.json({ok:true,token:'tok-'+userId,redirect:'/inbox',...options.body})}",
};

const startFixture = await loadFixture({ name: "oidc-route-start", entryPoint: "src/app/api/auth/oidc/start/route.ts", mocks });
const callbackFixture = await loadFixture({ name: "oidc-route-callback", entryPoint: "src/app/api/auth/oidc/callback/route.ts", mocks });
const completeFixture = await loadFixture({ name: "oidc-route-complete", entryPoint: "src/app/api/auth/oidc/complete/route.ts", mocks });
const start = await startFixture.import();
const callbackRoute = await callbackFixture.import();
const complete = await completeFixture.import();

const ORIGIN = "https://mail.test";
let idp;
let sqlite;
const idpsToClose = [];

before(async () => {
	idp = await startIdp();
});
after(async () => {
	sqlite?.close();
	delete globalThis.oidcRoute;
	for (const fixture of [startFixture, callbackFixture, completeFixture]) fixture.dispose();
	await Promise.all([idp, ...idpsToClose].map((provider) => provider?.close()));
});

/**
 * An in-memory SQLite behind drizzle's proxy driver. Every statement yields to the event loop first,
 * so two requests in flight really interleave their reads and writes.
 */
function install(extra) {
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
	globalThis.oidcRoute = { db, sqlite: database, ...extra };
	return database;
}

function setup({ env = {}, user = null, provider = idp } = {}) {
	sqlite?.close();
	sqlite = install({
		user,
		audit: [],
		logins: [],
		env: {
			APP_URL: ORIGIN,
			COWORKINC_OIDC_ISSUER: provider.issuer,
			COWORKINC_OIDC_CLIENT_ID: provider.clientId,
			COWORKINC_OIDC_CLIENT_SECRET: provider.clientSecret,
			COWORKINC_OIDC_LABEL: "Acme ID",
			COWORKINC_OIDC_REQUIRED_CLAIMS: '{"idp":"github"}',
			...env,
		},
	});
	sqlite.exec(
		`INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'owner@mail.test', 'Owner', 'x', 'admin', 1), ('u2', 'hello@mail.test', 'Other', 'x', 'user', 1)`,
	);
	sqlite
		.prepare("INSERT INTO user_identities (id, issuer, subject, user_id, created_at) VALUES ('i1', ?, 'kc-owner', 'u1', 1)")
		.run(provider.issuer);
}

const cookieOf = (res) => res.headers.getSetCookie().find((c) => c.startsWith("ep_oidc="))?.split(";")[0];
const oidcSetCookies = (res) => res.headers.getSetCookie().filter((c) => c.startsWith("ep_oidc="));
const bindingsIn = (cookie) => decodeURIComponent(cookie.slice("ep_oidc=".length)).split("~").filter(Boolean);
const target = (res) => {
	const url = new URL(res.headers.get("location"));
	url.searchParams.delete("reason");
	return url.pathname + url.search;
};
const reasonOf = (res) => new URL(res.headers.get("location")).searchParams.get("reason");
const ticketOf = (res) => new URL(res.headers.get("location")).hash.match(/^#oidc=(\S+)$/)?.[1] ?? null;
const count = (sql) => sqlite.prepare(sql).get().n;
const tickets = () => count("SELECT count(*) AS n FROM oidc_attempts WHERE purpose = 'ticket'");
const attempts = () => count("SELECT count(*) AS n FROM oidc_attempts");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");

async function begin({ purpose = "login", stepUpToken = "step-up-token", cookie, query = "" } = {}) {
	let res;
	if (purpose === "login") {
		res = await start.GET(new Request(`${ORIGIN}/api/auth/oidc/start${query}`, { headers: cookie ? { Cookie: cookie } : {} }));
	} else {
		res = await start.POST(
			new Request(`${ORIGIN}/api/auth/oidc/start`, {
				method: "POST",
				headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...(cookie ? { Cookie: cookie } : {}) },
				body: JSON.stringify({ purpose: "link", stepUpToken }),
			}),
		);
	}
	let location = null;
	if (purpose === "login") {
		const header = res.headers.get("location");
		if (header) location = new URL(header);
	} else if (res.status === 200) {
		location = new URL((await res.json()).url);
	}
	return { res, location, cookie: cookieOf(res) };
}

async function callback(query, cookie) {
	const url = new URL(`${ORIGIN}/api/auth/oidc/callback`);
	for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, value);
	return callbackRoute.GET(
		new Request(url, { headers: { ...(cookie ? { Cookie: cookie } : {}), "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" } }),
	);
}

async function finish(location, cookie, { authorize = {}, query = {} } = {}) {
	const { code, state } = await idp.authorize(location.href, authorize);
	return { res: await callback({ state, code, ...query }, cookie), code, state };
}

const redeem = (ticket, cookie, { headers = {}, body = { ticket } } = {}) =>
	complete.POST(
		new Request(`${ORIGIN}/api/auth/oidc/complete`, {
			method: "POST",
			headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...(cookie ? { Cookie: cookie } : {}), ...headers },
			body: typeof body === "string" ? body : JSON.stringify(body),
		}),
	);

const signIn = async () => {
	const { location, cookie } = await begin();
	const { res } = await finish(location, cookie);
	return { res, cookie, ticket: ticketOf(res) };
};

const now = Math.floor(Date.now() / 1000);
// The refusals of the Task 4 verification table (its "valid" rows removed); the required claim is idp=github.
const CLAIM_CASES = [
	["wrong signature", { signWith: "other" }],
	["algorithm none", { alg: "none" }],
	["HS256 confusion", { alg: "HS256" }],
	["wrong issuer", { claims: { iss: "https://evil.test/realms/x" } }],
	["wrong audience", { claims: { aud: "other" } }],
	["azp of another client", { claims: { azp: "other" } }],
	["several audiences, no azp", { claims: { aud: ["mailflare", "account"], azp: undefined } }],
	["expired", { claims: { exp: now - 3600, iat: now - 7200 } }],
	["not yet valid", { claims: { nbf: now + 3600 } }],
	["wrong nonce", { claims: { nonce: "x" } }],
	["no nonce", { claims: { nonce: undefined } }],
	["no subject", { claims: { sub: undefined } }],
	["empty subject", { claims: { sub: "" } }],
	["numeric subject", { claims: { sub: 42 } }],
	["subject of 256 characters", { claims: { sub: "a".repeat(256) } }],
	["required claim missing", { claims: { idp: undefined } }],
	["required claim different", { claims: { idp: "google" } }],
];

function captureLogs() {
	const lines = [];
	const original = {};
	for (const method of ["log", "info", "warn", "error", "debug"]) {
		original[method] = console[method];
		console[method] = (...args) => lines.push(args.map((arg) => (typeof arg === "string" ? arg : inspect(arg))).join(" "));
	}
	return {
		lines,
		restore() {
			for (const method of Object.keys(original)) console[method] = original[method];
		},
	};
}

test("start redirects to the IdP with state, nonce, an S256 challenge and the binding cookie, storing only hashes", async () => {
	setup();
	const { res, location } = await begin();
	assert.equal(res.status, 302);
	assert.equal(location.origin + location.pathname, `${idp.issuer}/auth`);
	assert.equal(location.searchParams.get("code_challenge_method"), "S256");
	assert.equal(location.searchParams.get("redirect_uri"), "https://mail.test/api/auth/oidc/callback");
	assert.equal(location.searchParams.get("scope"), "openid");
	assert.equal(res.headers.get("cache-control"), "no-store");
	const cookie = res.headers.getSetCookie().find((c) => c.startsWith("ep_oidc="));
	assert.match(cookie, /HttpOnly/);
	assert.match(cookie, /SameSite=Lax/);
	assert.match(cookie, /Max-Age=600/);
	const row = sqlite.prepare("SELECT * FROM oidc_attempts").get();
	const state = location.searchParams.get("state");
	const nonce = location.searchParams.get("nonce");
	assert.equal(row.state_hash, sha256(state));
	assert.equal(row.nonce_hash, sha256(nonce));
	assert.equal(row.binding_hash, sha256(bindingsIn(cookieOf(res))[0]));
	assert.notEqual(row.state_hash, state);
	assert.notEqual(row.nonce_hash, nonce);
	assert.equal(row.purpose, "login");
	assert.equal(row.user_id, null);
	assert.equal(location.searchParams.get("code_challenge"), createHash("sha256").update(row.code_verifier).digest("base64url"));
});

test("with COWORKINC_OIDC_ISSUER unset, or the client secret missing, every OIDC route answers 404", async () => {
	for (const env of [{ COWORKINC_OIDC_ISSUER: undefined }, { COWORKINC_OIDC_CLIENT_SECRET: undefined }]) {
		setup({ env });
		assert.equal((await begin()).res.status, 404);
		assert.equal((await begin({ purpose: "link" })).res.status, 404);
		assert.equal((await callback({ state: "s".repeat(20), code: "c" }, "ep_oidc=b")).status, 404);
		assert.equal((await redeem("t".repeat(20), "ep_oidc=b")).status, 404);
		assert.equal(attempts(), 0);
		assert.deepEqual(globalThis.oidcRoute.logins, []);
	}
});

test("GET start serves sign-in only: purpose=link, any other purpose and a stepUpToken query are refused with 404", async () => {
	setup();
	assert.equal((await begin({ query: "?purpose=link&stepUpToken=x" })).res.status, 404);
	assert.equal((await begin({ query: "?purpose=link" })).res.status, 404);
	assert.equal((await begin({ query: "?purpose=admin" })).res.status, 404);
	assert.equal(attempts(), 0);
	assert.equal((await begin({ query: "?purpose=login" })).res.status, 302);
	assert.equal(attempts(), 1);
});

test("a linked subject signs in: callback issues a ticket, complete runs completeLogin once and the ticket is single-use", async () => {
	setup();
	const { location, cookie } = await begin();
	const { res: cb } = await finish(location, cookie);
	assert.equal(cb.status, 302);
	const ticket = ticketOf(cb);
	assert.ok(ticket);
	assert.equal(new URL(cb.headers.get("location")).pathname, "/login");
	assert.equal(cb.headers.get("cache-control"), "no-store");
	const ok = await redeem(ticket, cookie);
	assert.equal(ok.status, 200);
	assert.deepEqual(await ok.json(), { ok: true, token: "tok-u1", redirect: "/inbox", method: "oidc" });
	assert.deepEqual(globalThis.oidcRoute.logins, [{ userId: "u1", options: { activity: "auth.oidc_login", body: { method: "oidc" } } }]);
	assert.equal((await redeem(ticket, cookie)).status, 401);
	assert.equal(globalThis.oidcRoute.logins.length, 1);
	assert.notEqual(sqlite.prepare("SELECT last_login_at FROM user_identities WHERE id = 'i1'").get().last_login_at, null);
	// only the hash of the ticket is stored
	assert.equal(count(`SELECT count(*) AS n FROM oidc_attempts WHERE state_hash = '${sha256(ticket)}' AND purpose = 'ticket'`), 1);
	assert.equal(count(`SELECT count(*) AS n FROM oidc_attempts WHERE state_hash = '${ticket}'`), 0);
});

test("a replayed, expired, cross-browser or tampered state is refused and issues nothing", async () => {
	// replay: the same callback URL twice
	setup();
	let { location, cookie } = await begin();
	const first = await finish(location, cookie);
	assert.ok(ticketOf(first.res));
	assert.equal(tickets(), 1);
	const replay = await callback({ state: first.state, code: first.code }, cookie);
	assert.equal(target(replay), "/login?error=oidc");
	assert.equal(tickets(), 1);
	assert.equal(globalThis.oidcRoute.logins.length, 0);
	assert.deepEqual(oidcSetCookies(replay), []);

	// expired
	setup();
	({ location, cookie } = await begin());
	sqlite.exec("UPDATE oidc_attempts SET expires_at = 1");
	let outcome = await finish(location, cookie);
	assert.equal(target(outcome.res), "/login?error=oidc");
	assert.equal(tickets(), 0);
	assert.equal(globalThis.oidcRoute.logins.length, 0);

	// no cookie, and another browser's cookie: refused, the attempt is not burned and the owner can still finish
	setup();
	({ location, cookie } = await begin());
	const other = await begin();
	const authorized = await idp.authorize(location.href);
	for (const wrong of [undefined, other.cookie, "ep_oidc=garbage"]) {
		const refused = await callback({ state: authorized.state, code: authorized.code }, wrong);
		assert.equal(target(refused), "/login?error=oidc");
		assert.equal(tickets(), 0);
		assert.deepEqual(oidcSetCookies(refused), []);
	}
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE used_at IS NOT NULL"), 0);
	assert.ok(ticketOf(await callback({ state: authorized.state, code: authorized.code }, cookie)));

	// tampered state
	setup();
	({ location, cookie } = await begin());
	const real = await idp.authorize(location.href);
	const tampered = real.state.slice(0, -1) + (real.state.endsWith("A") ? "B" : "A");
	outcome = await callback({ state: tampered, code: real.code }, cookie);
	assert.equal(target(outcome), "/login?error=oidc");
	assert.equal(tickets(), 0);
	assert.deepEqual(oidcSetCookies(outcome), []);
	for (const state of [undefined, "", "s".repeat(201)]) {
		assert.equal(target(await callback({ state, code: real.code }, cookie)), "/login?error=oidc");
	}
	assert.equal(globalThis.oidcRoute.logins.length, 0);
});

test("two concurrent callbacks for one state yield exactly one ticket", async () => {
	setup();
	const { location, cookie } = await begin();
	// two distinct IdP codes for the same state, so the IdP's own single-use code cannot mask a double claim
	const a = await idp.authorize(location.href);
	const b = await idp.authorize(location.href);
	assert.equal(a.state, b.state);
	const responses = await Promise.all([callback({ state: a.state, code: a.code }, cookie), callback({ state: b.state, code: b.code }, cookie)]);
	assert.equal(responses.filter((res) => ticketOf(res)).length, 1);
	assert.equal(responses.filter((res) => target(res) === "/login?error=oidc").length, 1);
	assert.equal(tickets(), 1);
});

test("two attempts in flight both complete", async () => {
	setup();
	const first = await begin();
	const second = await begin({ cookie: first.cookie });
	assert.equal(bindingsIn(second.cookie).length, 2);
	const finalCookie = second.cookie;
	const secondDone = await finish(second.location, finalCookie);
	const firstDone = await finish(first.location, finalCookie);
	const secondTicket = ticketOf(secondDone.res);
	const firstTicket = ticketOf(firstDone.res);
	assert.ok(firstTicket && secondTicket && firstTicket !== secondTicket);
	assert.equal(tickets(), 2);
	assert.equal((await redeem(firstTicket, finalCookie)).status, 200);
	assert.equal((await redeem(secondTicket, finalCookie)).status, 200);
	assert.equal(globalThis.oidcRoute.logins.length, 2);
});

for (const [name, options] of CLAIM_CASES) {
	test(`ID token refused: ${name}`, async () => {
		setup();
		const { location, cookie } = await begin();
		const { res } = await finish(location, cookie, { authorize: options });
		assert.equal(res.status, 302);
		assert.equal(target(res), "/login?error=oidc");
		assert.match(reasonOf(res), /^(id_token|claims)$/);
		assert.equal(tickets(), 0);
		assert.deepEqual(globalThis.oidcRoute.logins, []);
		assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE used_at IS NOT NULL"), 1);
	});
}

test("a token endpoint failure, an IdP error and a missing code all end in the failure redirect", async () => {
	setup();
	let { location, cookie } = await begin();
	let outcome = await finish(location, cookie, { query: { code: "not-a-code-of-the-idp" } });
	assert.equal(target(outcome.res), "/login?error=oidc");
	({ location, cookie } = await begin());
	outcome = await finish(location, cookie, { query: { code: undefined } });
	assert.equal(target(outcome.res), "/login?error=oidc");
	({ location, cookie } = await begin());
	outcome = await finish(location, cookie, { query: { error: "access_denied" } });
	assert.equal(target(outcome.res), "/login?error=oidc");
	idp.state.omitIdToken = true;
	try {
		({ location, cookie } = await begin());
		outcome = await finish(location, cookie);
		assert.equal(target(outcome.res), "/login?error=oidc");
	} finally {
		idp.state.omitIdToken = false;
	}
	assert.equal(tickets(), 0);
	assert.deepEqual(globalThis.oidcRoute.logins, []);
});

test("an unlinked subject is refused and creates nothing, even with the same e-mail as a mailbox", async () => {
	setup();
	const users = count("SELECT count(*) AS n FROM users");
	const identities = count("SELECT count(*) AS n FROM user_identities");
	const { location, cookie } = await begin();
	const { res } = await finish(location, cookie, { authorize: { claims: { sub: "someone-else", email: "hello@mail.test", email_verified: true } } });
	assert.equal(target(res), "/login?error=oidc");
	assert.equal(reasonOf(res), "unlinked");
	assert.equal(tickets(), 0);
	assert.equal(count("SELECT count(*) AS n FROM users"), users);
	assert.equal(count("SELECT count(*) AS n FROM user_identities"), identities);
	assert.deepEqual(globalThis.oidcRoute.logins, []);
});

test("a disabled or deleted account is refused at the callback and at redemption", async () => {
	for (const change of ["disabled = 1", "deleted_at = 1"]) {
		// (a) the account is unusable before the callback
		setup();
		sqlite.exec(`UPDATE users SET ${change} WHERE id = 'u1'`);
		let { location, cookie } = await begin();
		let { res } = await finish(location, cookie);
		assert.equal(target(res), "/login?error=oidc");
		assert.equal(tickets(), 0);
		assert.equal(sqlite.prepare("SELECT last_login_at FROM user_identities WHERE id = 'i1'").get().last_login_at, null);

		// (b) the ticket is issued, then the account is disabled or deleted before redemption
		setup();
		({ location, cookie } = await begin());
		({ res } = await finish(location, cookie));
		const ticket = ticketOf(res);
		assert.ok(ticket);
		sqlite.exec(`UPDATE users SET ${change} WHERE id = 'u1'`);
		const refused = await redeem(ticket, cookie);
		assert.equal(refused.status, 403);
		assert.equal((await refused.json()).code, "account_disabled");
		assert.deepEqual(globalThis.oidcRoute.logins, []);
	}
});

test("a ticket is bound to the browser that started the attempt", async () => {
	setup();
	const { location, cookie } = await begin();
	const other = await begin();
	const { res } = await finish(location, cookie);
	const ticket = ticketOf(res);
	for (const wrong of [undefined, other.cookie, "ep_oidc=garbage"]) {
		const refused = await redeem(ticket, wrong);
		assert.equal(refused.status, 401);
		assert.equal((await refused.json()).code, "oidc_failed");
	}
	assert.deepEqual(globalThis.oidcRoute.logins, []);
	const ok = await redeem(ticket, cookie);
	assert.equal(ok.status, 200);
	assert.equal(globalThis.oidcRoute.logins.length, 1);
});

test("purpose separation: a login state is no ticket, and a ticket is no state", async () => {
	setup();
	const { location, cookie } = await begin();
	const state = location.searchParams.get("state");
	const refused = await redeem(state, cookie);
	assert.equal(refused.status, 401);
	assert.equal((await refused.json()).code, "oidc_failed");
	assert.deepEqual(globalThis.oidcRoute.logins, []);
	// the refusal did not burn the attempt
	const { res } = await finish(location, cookie);
	const ticket = ticketOf(res);
	assert.ok(ticket);
	const asState = await callback({ state: ticket, code: "whatever-code-value" }, cookie);
	assert.equal(target(asState), "/login?error=oidc");
	// nor the ticket
	assert.equal((await redeem(ticket, cookie)).status, 200);
});

test("an IdP that is down at start fails cleanly and sign-in works once it answers", async () => {
	const fresh = await startIdp();
	idpsToClose.push(fresh);
	setup({ provider: fresh });
	fresh.state.down = true;
	const failed = await begin();
	assert.equal(failed.res.status, 302);
	assert.equal(target(failed.res), "/login?error=oidc");
	assert.equal(attempts(), 0);
	assert.deepEqual(oidcSetCookies(failed.res), []);
	fresh.state.down = false;
	const ok = await begin();
	assert.equal(ok.res.status, 302);
	assert.equal(ok.location.origin + ok.location.pathname, `${fresh.issuer}/auth`);
	assert.equal(attempts(), 1);
});

test("complete refuses a foreign-site request and a malformed body", async () => {
	setup();
	const { location, cookie } = await begin();
	const { res } = await finish(location, cookie);
	const ticket = ticketOf(res);
	const foreign = await redeem(ticket, cookie, { headers: { "Sec-Fetch-Site": "cross-site" } });
	assert.equal(foreign.status, 403);
	assert.equal((await foreign.json()).code, "verification_failed");
	for (const body of [{}, { ticket: 12345678 }, { ticket: "short" }, { ticket: "t".repeat(201) }, "not json", "[]"]) {
		const bad = await redeem(ticket, cookie, { body });
		assert.equal(bad.status, 400);
		assert.equal((await bad.json()).code, "invalid_request");
	}
	// none of the refusals spent the ticket
	assert.equal((await redeem(ticket, cookie)).status, 200);
});

test("the rate limiter refuses start, callback and complete without touching any state", async () => {
	setup();
	const { location, cookie } = await begin();
	const { code, state } = await idp.authorize(location.href);
	const issued = await signIn();
	const before = attempts();
	const usedBefore = count("SELECT count(*) AS n FROM oidc_attempts WHERE used_at IS NOT NULL");
	globalThis.oidcRoute.env.LOGIN_RATE_LIMIT = { limit: async () => ({ success: false }) };

	const blockedStart = await begin();
	assert.equal(target(blockedStart.res), "/login?error=oidc");
	assert.equal(attempts(), before);
	assert.equal(blockedStart.cookie, undefined);

	const blockedCallback = await callback({ state, code }, cookie);
	assert.equal(target(blockedCallback), "/login?error=oidc");
	assert.equal(count("SELECT count(*) AS n FROM oidc_attempts WHERE used_at IS NOT NULL"), usedBefore);

	const blockedComplete = await redeem(issued.ticket, issued.cookie);
	assert.equal(blockedComplete.status, 429);
	assert.equal(blockedComplete.headers.get("retry-after"), "60");
	assert.equal((await blockedComplete.json()).code, "rate_limited");

	const blockedLink = await begin({ purpose: "link" });
	assert.equal(blockedLink.res.status, 429);
	assert.equal(blockedLink.res.headers.get("retry-after"), "60");
	assert.equal(attempts(), before);
	assert.deepEqual(globalThis.oidcRoute.logins, []);

	// once the limiter lets requests through again, nothing was burned
	delete globalThis.oidcRoute.env.LOGIN_RATE_LIMIT;
	assert.ok(ticketOf(await callback({ state, code }, cookie)));
	assert.equal((await redeem(issued.ticket, issued.cookie)).status, 200);
});

test("the binding cookie: kept when a ticket is issued, only its own binding removed after a refusal", async () => {
	setup();
	// a ticket keeps the cookie
	let a = await begin();
	const done = await finish(a.location, a.cookie);
	assert.ok(ticketOf(done.res));
	assert.deepEqual(oidcSetCookies(done.res), []);

	// two attempts in flight: refusing one removes only its binding
	setup();
	a = await begin();
	const b = await begin({ cookie: a.cookie });
	const [bindingA, bindingB] = bindingsIn(b.cookie);
	const refused = await finish(a.location, b.cookie, { authorize: { claims: { nonce: "x" } } });
	assert.equal(target(refused.res), "/login?error=oidc");
	const set = oidcSetCookies(refused.res);
	assert.equal(set.length, 1);
	assert.deepEqual(bindingsIn(set[0].split(";")[0]), [bindingB]);
	assert.match(set[0], /Max-Age=600/);
	assert.ok(bindingA);
	// the other attempt still completes with the remaining cookie
	const rest = await finish(b.location, set[0].split(";")[0]);
	assert.ok(ticketOf(rest.res));

	// a single binding: the cookie is cleared
	setup();
	a = await begin();
	const cleared = await finish(a.location, a.cookie, { authorize: { claims: { idp: "google" } } });
	assert.equal(oidcSetCookies(cleared.res).length, 1);
	assert.match(oidcSetCookies(cleared.res)[0], /^ep_oidc=;.*Max-Age=0/);

	// a refusal before the state is consumed leaves the cookie alone (covered above for replay, tamper and cross-browser)
	// complete removes the redeemed ticket's own binding only
	setup();
	a = await begin();
	const c = await begin({ cookie: a.cookie });
	const ticketA = ticketOf((await finish(a.location, c.cookie)).res);
	const [, bindingC] = bindingsIn(c.cookie);
	const ok = await redeem(ticketA, c.cookie);
	assert.equal(ok.status, 200);
	assert.deepEqual(bindingsIn(oidcSetCookies(ok)[0].split(";")[0]), [bindingC]);
	// and a single binding is cleared
	setup();
	a = await begin();
	const single = await redeem(ticketOf((await finish(a.location, a.cookie)).res), a.cookie);
	assert.match(oidcSetCookies(single)[0], /^ep_oidc=;.*Max-Age=0/);
});

test("no log line of any route contains a code, state, nonce, verifier, ticket, binding or the client secret", async () => {
	setup();
	const secrets = new Set([idp.clientSecret]);
	const logs = captureLogs();
	try {
		const remember = async (location, cookie, extra = []) => {
			secrets.add(location.searchParams.get("state"));
			secrets.add(location.searchParams.get("nonce"));
			for (const binding of bindingsIn(cookie)) secrets.add(binding);
			for (const row of sqlite.prepare("SELECT code_verifier FROM oidc_attempts WHERE code_verifier IS NOT NULL").all()) secrets.add(row.code_verifier);
			for (const value of extra) secrets.add(value);
		};
		// success, then redemption
		let { location, cookie } = await begin();
		let outcome = await finish(location, cookie);
		const ticket = ticketOf(outcome.res);
		await remember(location, cookie, [outcome.code, ticket]);
		assert.equal((await redeem(ticket, cookie)).status, 200);
		// refused ID token, unlinked subject, bad code, IdP error, IdP down at the token endpoint
		for (const [authorize, query] of [
			[{ claims: { nonce: "x" } }, {}],
			[{ claims: { sub: "someone-else" } }, {}],
			[{}, { code: "bogus-code-of-the-attacker" }],
			[{}, { error: "access_denied", error_description: "secret-looking-description" }],
		]) {
			({ location, cookie } = await begin());
			outcome = await finish(location, cookie, { authorize, query });
			await remember(location, cookie, [outcome.code, query.code ?? "", query.error_description ?? ""]);
			assert.equal(target(outcome.res), "/login?error=oidc");
		}
		({ location, cookie } = await begin());
		const authorized = await idp.authorize(location.href);
		idp.state.down = true;
		try {
			await remember(location, cookie, [authorized.code]);
			assert.equal(target(await callback({ state: authorized.state, code: authorized.code }, cookie)), "/login?error=oidc");
		} finally {
			idp.state.down = false;
		}
		// redemption refusals
		await redeem(ticket, cookie);
		await redeem("wrong-ticket-value-x", cookie);
	} finally {
		logs.restore();
	}
	const text = logs.lines.join("\n");
	for (const reason of ["claims", "unlinked", "token_exchange", "idp_error"]) assert.ok(logs.lines.some((line) => line.includes(reason)), `a line names ${reason}`);
	for (const secret of secrets) {
		if (!secret) continue;
		assert.ok(secret.length >= 6, "the secret is long enough to be meaningful");
		assert.equal(text.includes(secret), false, `a log line contains ${secret.slice(0, 6)}...`);
	}
});
