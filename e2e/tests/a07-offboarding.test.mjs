// A7. Offboarding against real Authentik 2026.8.7. Answers the open questions by experiment and measures the delay from
// a change in Authentik to loss of access per protocol. Short intervals: OIDC_ACCESS_CHECK_MINUTES=5 (the minimum),
// OIDC_REVOCATION_GRACE_MINUTES=0. Runs ~50 minutes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { appLogs, compose, cx, cxJson, docker, ensureProviderProxy, record, secrets, sleep, spawnLive, toxi, web, PROJECT, COMPOSE_FILE, RUN_DIR } from "../lib/stack.mjs";
import { ak, deleteUser, ensureUser, events as akEvents, issuerOf, patchProvider, refreshTokens, setUserActive, userSessions } from "../lib/authentik.mjs";
import { DOMAIN, HOST, adminSession, ensureSingle, eventually, inbox, sql } from "../lib/world.mjs";
import { oidcListing, probeAll, stateOf } from "../lib/offboarding.mjs";
import { join } from "node:path";
import { xfail } from "../lib/xfail.mjs";

const PW = () => secrets().USER_PASSWORD;
const browser = (args, timeout = 240_000) => cxJson(["node", "/e2e/scripts/browser.mjs", JSON.stringify(args)], { timeout, allowFail: true });
// The deleted victim gets a new name each run: a re-created Authentik user has a new pk, so a new hashed `sub`, and
// would be refused (wrong_account) by the account bound to the old one.
const QUINN = `quinn${Date.now().toString(36).slice(-5)}`;
const VICTIMS = ["olga", "pete", QUINN, "rita"];
const BYSTANDERS = ["sam", "tina", "uma", "vic", "walt", "xena"];
const Q4USERS = ["yuri", "zed"]; // back-channel delivery: zed with the app up (control), yuri with the app down
const email = (u) => `${u}@${DOMAIN}`;
const ctx = { creds: {}, ak: {} };

function bg(args) {
	const child = spawnLive("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--env-file", join(RUN_DIR, "stack.env"), "exec", "-T", "clients", ...args]);
	let out = "";
	child.stdout.on("data", (c) => { out += c; });
	child.stderr.on("data", (c) => { out += c; });
	return { child, output: () => out, done: new Promise((r) => child.on("exit", r)) };
}

async function listingStates(users) {
	const l = await oidcListing();
	return Object.fromEntries(users.map((u) => {
		const s = stateOf(l, email(u));
		return [u, s ? { state: s.state, monitored: s.monitored, lastError: s.lastError ?? null, lastCheckAt: s.lastCheckAt ?? s.lastCheckedAt ?? null } : null];
	}));
}

test("A7 offboarding against Authentik", { timeout: 5 * 3_600_000 }, async (t) => {
	await ensureProviderProxy();
	await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1" } });
	const admin = await adminSession();
	const davProto = (await admin.json("GET", "/api/app-passwords")).availableProtocols.find((p) => /dav|calendar/i.test(p));

	await t.test("setup: Authentik users, group-bound application, first SSO sign-in of everyone", async () => {
		// Application access by group, so removal from the group can be tested (Q6).
		const groupName = "mfe2e-mail-users";
		let group = (await ak("GET", `/core/groups/?name=${groupName}`)).results[0];
		if (!group) group = await ak("POST", "/core/groups/", { name: groupName });
		const app = (await ak("GET", "/core/applications/?slug=mf-single&superuser_full_list=true")).results[0];
		const bindings = (await ak("GET", `/policies/bindings/?target=${app.pk}`)).results;
		if (!bindings.some((b) => b.group === group.pk)) await ak("POST", "/policies/bindings/", { target: app.pk, group: group.pk, order: 0, enabled: true, negate: false, timeout: 30 });
		ctx.group = group;
		// The binding stays for the whole A7 run, then goes: later scenarios (A6) sign in people outside the group.
		t.after(async () => {
			const own = (await ak("GET", `/policies/bindings/?target=${app.pk}`)).results.filter((b) => b.group === group.pk);
			for (const b of own) await ak("DELETE", `/policies/bindings/${b.pk}/`).catch(() => null);
		});
		for (const u of [...VICTIMS, ...BYSTANDERS, ...Q4USERS, "alice", "frank"]) {
			const user = await ensureUser({ username: u, email: email(u), name: u, password: PW() });
			ctx.ak[u] = user;
			await ak("POST", `/core/groups/${group.pk}/add_user/`, { pk: user.pk }).catch(() => null);
		}
		const logins = {};
		for (const u of [...VICTIMS, ...BYSTANDERS, ...Q4USERS]) {
			let r = browser({ op: "login", appHost: HOST, user: u, pass: PW() });
			const firstError = r.ok ? undefined : (r.error ?? r.alert ?? "no ok");
			if (!r.ok) r = browser({ op: "login", appHost: HOST, user: u, pass: PW() });
			logins[u] = { ok: r.ok, consent: !!r.consentPrompt, alert: r.alert, retriedAfter: firstError };
			ctx.creds[u] = { email: email(u), session: r.session };
		}
		const tokens = sql("select u.email, length(r.token) > 0 as has, r.expires_at from oidc_refresh_tokens r join users u on u.id = r.user_id");
		const sids = sql("select u.email, count(*) n from oidc_sessions s join users u on u.id = s.user_id group by u.email");
		const states = await listingStates([...VICTIMS, ...BYSTANDERS]);
		record("A7", "observed", { part: "Q1/Q2 refresh token issued and sid recorded", logins, refreshTokens: tokens, sessionsWithSid: sids, states, consentFlow: "default-provider-authorization-implicit-consent" });
		assert.ok(Object.values(logins).every((l) => l.ok), JSON.stringify(logins));
	});

	await t.test("setup: olga's app password and API key, created through provider step-up", async () => {
		// Step-up with back-channel logout on fails (D-STEPUP-BCL, A6): create the credentials with it off, then turn it back on.
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1", OIDC_BACKCHANNEL_LOGOUT: "0" } });
		const ap = browser({ op: "stepup", appHost: HOST, user: "olga", pass: PW(), action: "app_password.create", protocols: ["imap", "submission", "jmap", davProto] });
		const key = browser({ op: "stepup", appHost: HOST, user: "olga", pass: PW(), action: "api_key.create" });
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1", OIDC_BACKCHANNEL_LOGOUT: "1" } });
		const login = browser({ op: "login", appHost: HOST, user: "olga", pass: PW() });
		ctx.creds.olga = { email: email("olga"), session: login.session, appKey: ap.key, apiKey: key.key };
		const before = await probeAll(ctx.creds.olga);
		record("A7", "observed", { part: "olga credentials", appPassword: ap.createStatus, apiKey: key.createStatus, apError: ap.createError ?? ap.error, apHandover: ap.handoverStatus, apSteps: (ap.steps ?? []).slice(-6), keyError: key.createError ?? key.error, probe: before });
		assert.ok(ap.key && key.key, JSON.stringify({ ap: ap.createError ?? ap.error, key: key.createError ?? key.error }));
		assert.ok(Object.entries(before).filter(([k]) => k !== "ms").every(([, v]) => v === true), `all access works before: ${JSON.stringify(before)}`);
	});

	await t.test("HS256 logout token signed with the client secret is refused (Q8)", async () => {
		const s = secrets();
		const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
		const now = Math.floor(Date.now() / 1000);
		const head = b64({ alg: "HS256", typ: "logout+jwt" });
		const sub = sql(`select subject from oidc_identities i join users u on u.id = i.user_id where u.email = '${email("tina")}'`)[0]?.subject;
		const body = b64({ iss: issuerOf("single"), aud: s.OIDC.single.clientId, iat: now, jti: randomUUID(), sub, events: { "http://schemas.openid.net/event/backchannel-logout": {} } });
		const sig = createHmac("sha256", s.OIDC.single.clientSecret).update(`${head}.${body}`).digest("base64url");
		const res = await web({ host: HOST, method: "POST", path: "/api/auth/oidc/backchannel-logout", body: `logout_token=${head}.${body}.${sig}`, headers: { "Content-Type": "application/x-www-form-urlencoded" } });
		const tina = await web({ host: HOST, path: "/api/auth/me", headers: { Cookie: `ep_session=${ctx.creds.tina.session}` } });
		record("A7", res.status === 400 && tina.status === 200 ? "pass" : "fail", { part: "Q8 HS256 logout token", httpStatus: res.status, body: res.text.slice(0, 200), tinaSessionStillValid: tina.status === 200 });
		assert.equal(res.status, 400);
		assert.equal(tina.status, 200);
	});

	await t.test("wave 1: deactivate (live session), deactivate (no session), delete, remove from group; measure", async () => {
		// pete: end his Authentik sessions first (that alone may send a logout token), then deactivate later.
		const peteSessions = await userSessions(ctx.ak.pete.pk);
		for (const s of peteSessions) await ak("DELETE", `/core/authenticated_sessions/${s.uuid}/`).catch(() => null);
		await sleep(30_000);
		const olgaSessions = (await userSessions(ctx.ak.olga.pk)).length;
		const auditBefore = (await oidcListing()).events?.length ?? 0;
		const hold = bg(["python3", "/e2e/scripts/imap_tool.py", "hold", email("olga"), ctx.creds.olga.appKey, "5", "2400"]);
		await eventually(() => /noop/.test(hold.output()), 30_000);
		const T0 = Date.now();
		await setUserActive(ctx.ak.olga.pk, false);
		await setUserActive(ctx.ak.pete.pk, false);
		await deleteUser(ctx.ak[QUINN].pk);
		await ak("POST", `/core/groups/${ctx.group.pk}/remove_user/`, { pk: ctx.ak.rita.pk });
		record("A7", "observed", { part: "wave 1 start", at: new Date(T0).toISOString(), olgaLiveAuthentikSessions: olgaSessions, peteSessionsEndedBefore: peteSessions.length });
		const lost = {};
		const stateSeen = {};
		let mailStoredWhileSuspended = null;
		const deadline = T0 + 16 * 60_000;
		while (Date.now() < deadline) {
			const p = await probeAll(ctx.creds.olga);
			const elapsed = Math.round((Date.now() - T0) / 1000);
			for (const [k, v] of Object.entries(p)) if (k !== "ms" && v === false && lost[k] === undefined) lost[k] = elapsed;
			if (lost.imapOpen === undefined && /closed/.test(hold.output())) lost.imapOpen = elapsed;
			const states = await listingStates(VICTIMS);
			for (const [u, s] of Object.entries(states)) if (s && (stateSeen[u]?.state !== s.state)) stateSeen[u] = { state: s.state, at: elapsed, lastError: s.lastError };
			if (states.olga?.state === "suspended" && mailStoredWhileSuspended === null) {
				const subject = `while suspended ${Date.now()}`;
				cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", email("olga"), "--from", "x@sender.example", "--header", `Subject: ${subject}`, "--body", "kept?"], { allowFail: true });
				await sleep(5000);
				mailStoredWhileSuspended = sql(`select count(*) n from messages where subject = '${subject}'`)[0].n === 1;
			}
			const done = ["web", "apiKey", "jmap", "dav", "imapNew", "submission", "imapOpen"].every((k) => lost[k] !== undefined) && ["olga", "pete", QUINN].every((u) => stateSeen[u]?.state === "suspended");
			if (done) break;
			await sleep(15_000);
		}
		hold.child.kill();
		const listing = await oidcListing();
		const newEvents = (listing.events ?? []).slice(0, Math.max(0, (listing.events?.length ?? 0) - auditBefore));
		const logs = appLogs().split("\n").filter((l) => /oidc|offboard|logout|suspend/i.test(l)).slice(-40);
		const akLogout = await akEvents({ search: "logout" }).catch((e) => String(e));
		record("A7", "observed", {
			part: "wave 1 result (Q3, Q6, Q7, Q11)", secondsToLoss_olga: lost, stateTransitions: stateSeen, mailStoredWhileSuspended,
			auditEvents: newEvents.map((e) => ({ action: e.action, user: e.targetEmail, at: e.createdAt, meta: e.metadata })).slice(0, 30),
			appLogTail: logs, authentikEvents: Array.isArray(akLogout) ? akLogout.slice(0, 10).map((e) => ({ action: e.action, created: e.created, user: e.user?.username })) : akLogout,
		});
		assert.equal(stateSeen.olga?.state, "suspended", "olga suspended");
		assert.ok(mailStoredWhileSuspended, "mail for a suspended account is stored");
	});

	await t.test("reinstatement by signing in again", async () => {
		await setUserActive(ctx.ak.olga.pk, true);
		const r = browser({ op: "login", appHost: HOST, user: "olga", pass: PW() });
		const after = await probeAll({ ...ctx.creds.olga, session: r.session });
		const st = await listingStates(["olga"]);
		record("A7", r.ok && after.imapNew ? "pass" : "fail", { part: "reinstatement", login: { ok: r.ok, alert: r.alert }, accessAfter: after, state: st.olga });
		assert.ok(r.ok, JSON.stringify(r));
		assert.ok(after.imapNew && after.apiKey, `kept credentials work again: ${JSON.stringify(after)}`);
	});

	await t.test("back-channel logout POST while the app is down: does Authentik retry? (Q4)", async () => {
		const me = (u) => web({ host: HOST, path: "/api/auth/me", headers: { Cookie: `ep_session=${ctx.creds[u].session}` } }).then((r) => r.status).catch(() => 0);
		const endSessions = async (u) => { const ss = await userSessions(ctx.ak[u].pk); for (const s of ss) await ak("DELETE", `/core/authenticated_sessions/${s.uuid}/`).catch(() => null); return ss.length; };
		const jtis = () => sql("select count(*) n from oidc_logout_jtis")[0].n;
		const until = async (u, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if ((await me(u)) === 401) return Math.round((Date.now() - t0) / 1000); await sleep(3000); } return null; };
		// Control: app up. Ending zed's Authentik sessions should send a logout token now.
		const zedBefore = await me("zed");
		const jti0 = jtis();
		const zedSessions = await endSessions("zed");
		const zedLostAfter = await until("zed", 120_000);
		const jti1 = jtis();
		// Experiment: app stopped while Authentik sends yuri's logout token; Caddy answers 502 for the dead upstream.
		const yuriBefore = await me("yuri");
		compose(["stop", "-t", "10", "app"]);
		const stoppedAt = Date.now();
		const yuriSessions = await endSessions("yuri");
		await sleep(90_000);
		compose(["start", "app"]);
		await eventually(async () => (await me("sam")) === 200, 120_000);
		const downSeconds = Math.round((Date.now() - stoppedAt) / 1000);
		// Watch for 4 minutes: shorter than the 5-minute access check, so a revocation here can only come from a retried POST.
		const yuriLostAfter = await until("yuri", 4 * 60_000);
		const jti2 = jtis();
		const akEvts = await akEvents({ ordering: "-created", page_size: "40" }).catch((e) => String(e));
		const relevant = Array.isArray(akEvts) ? akEvts.filter((e) => /logout|backchannel|task|error/i.test(`${e.action} ${JSON.stringify(e.context ?? {})}`)).slice(0, 12).map((e) => ({ action: e.action, created: e.created, msg: String(e.context?.message ?? "").slice(0, 160) })) : akEvts;
		const tasks = await ak("GET", "/tasks/tasks/?ordering=-mtime&page_size=30").then((r) => (r.results ?? []).filter((x) => /logout|backchannel/i.test(JSON.stringify(x))).slice(0, 8).map((x) => ({ name: x.actor_name ?? x.name, status: x.aggregated_status ?? x.status, retries: x.retries, mtime: x.mtime, msgs: (x.messages ?? []).slice(-2) }))).catch((e) => String(e).slice(0, 200));
		const retried = yuriLostAfter !== null;
		record("A7", "observed", { part: "Q4 back-channel retry", control: { zedBefore, zedSessions, zedLostAfterSeconds: zedLostAfter, logoutJtisAdded: jti1 - jti0 }, experiment: { yuriBefore, yuriSessions, appDownSeconds: downSeconds, yuriLostWithin4MinAfterRestart: yuriLostAfter, logoutJtisAdded: jti2 - jti1 }, authentikRetried: retried, authentikEvents: relevant, authentikTasks: tasks });
		assert.equal(zedBefore, 200);
	});

	await t.test("lost rotation response: the refresh request reaches Authentik, its answer never returns (Q5)", async () => {
		// Rotation on every refresh (threshold 0). limit_data closes each provider connection after 2600 bytes towards the
		// app: the TLS handshake (~2.3 KB) completes and Authentik processes the request, the response is cut. A
		// timeout/blackhole toxic would also stop the handshake, so no request would land (the first run's mistake).
		await patchProvider("single", { refresh_token_threshold: "seconds=0" });
		// First a completed check cycle with the provider reachable, so discovery and keys are cached: a cut discovery
		// answer would abort the check before any refresh request is sent (what happened on the first limit_data run).
		const waitFrom = Date.now();
		await eventually(async () => {
			const s = await listingStates(BYSTANDERS);
			return Object.values(s).some((x) => x?.lastCheckAt && Date.parse(x.lastCheckAt) > waitFrom) || null;
		}, 12 * 60_000, 15_000);
		const since = new Date().toISOString();
		await toxi("POST", "/proxies/authentik/toxics", { name: "cut", type: "limit_data", stream: "downstream", attributes: { bytes: 2600 } });
		const t0 = Date.now();
		const before = await listingStates(BYSTANDERS);
		await sleep(6 * 60_000);
		await toxi("DELETE", "/proxies/authentik/toxics/cut");
		const until = new Date().toISOString();
		const during = await listingStates(BYSTANDERS);
		await sleep(11 * 60_000);
		const after = await listingStates(BYSTANDERS);
		const akLog = docker(["logs", "--since", since, "--until", until, "mfe2e-authentik-server-1"], { allowFail: true });
		const landed = `${akLog.stdout}${akLog.stderr}`.split("\n").filter((l) => l.includes("/application/o/token/")).map((l) => (l.match(/"status": (\d+)/) ?? [])[1]);
		// Only users that were active when the cut started count (an earlier part may have suspended one on purpose).
		const activeBefore = Object.keys(after).filter((u) => before[u]?.state === "active");
		const suspended = activeBefore.filter((u) => after[u]?.state === "suspended");
		// A refresh whose answer was lost: Authentik rotated (old token revoked), the app kept the old one, so the next
		// check gets invalid_grant for a person still active at the provider.
		const lostToken = activeBefore.filter((u) => after[u]?.state !== "active" && /invalid_grant/.test(after[u]?.lastError ?? ""));
		const access = ctx.creds.sam?.session ? (await web({ host: HOST, path: "/api/auth/me", headers: { Cookie: `ep_session=${ctx.creds.sam.session}` } })).status : null;
		record("A7", suspended.length === 0 && landed.length > 0 ? "pass" : "fail", { part: "Q5 lost rotation response (limit_data)", minutes: Math.round((Date.now() - t0) / 60000), tokenRequestsThatReachedAuthentik: landed.length, statuses: [...new Set(landed)], before, during, after, suspendedActiveUsers: suspended, lostRefreshToken: lostToken, samWeb: access });
		assert.ok(landed.length > 0, "refresh requests reached Authentik while answers were cut");
		assert.deepEqual(suspended, [], "no active user suspended after lost rotation responses");
		await xfail("D-ROTLOST: a lost rotation answer leaves the app with a revoked refresh token (active users turn suspect)", "A7", () => assert.deepEqual(lostToken, [], JSON.stringify(Object.fromEntries(lostToken.map((u) => [u, after[u]])))));
	});

	await t.test("refresh-token threshold: Authentik answers a refresh without a new refresh token (Q9)", async () => {
		// Q5 deliberately ends with the bystanders suspect (D-ROTLOST, still open): their refresh tokens were revoked by
		// rotations whose answers were cut. Q9 is about the threshold only, so it starts from a clean state: each bystander
		// signs in again (as in the reinstatement test) and must be active before the threshold is raised. The security
		// assertion is unchanged: nobody may be suspended/suspect after 11 minutes at days=29.
		await patchProvider("single", { refresh_token_threshold: "seconds=0" });
		for (const u of BYSTANDERS) {
			const r = browser({ op: "login", appHost: HOST, user: u, pass: PW() });
			assert.ok(r.ok, `${u} signs in again: ${JSON.stringify(r)}`);
		}
		const fresh = await listingStates(BYSTANDERS);
		assert.deepEqual(Object.entries(fresh).filter(([, s]) => s?.state !== "active").map(([u]) => u), [], "precondition: bystanders active before Q9");
		await patchProvider("single", { refresh_token_threshold: "days=29" });
		const t0 = Date.now();
		await sleep(11 * 60_000);
		const after = await listingStates(BYSTANDERS);
		await patchProvider("single", { refresh_token_threshold: "seconds=0" });
		const notActive = Object.entries(after).filter(([, s]) => s?.state === "suspended" || s?.state === "suspect").map(([u]) => u);
		record("A7", notActive.length === 0 ? "pass" : "fail", { part: "Q9 threshold days=29", minutes: Math.round((Date.now() - t0) / 60000), after, notActive });
		assert.deepEqual(notActive, []);
	});

	await t.test("provider outage longer than the check interval suspends nobody", async () => {
		await toxi("POST", "/proxies/authentik", { enabled: false });
		await sleep(8 * 60_000);
		const during = await listingStates(BYSTANDERS);
		await toxi("POST", "/proxies/authentik", { enabled: true });
		await sleep(6 * 60_000);
		const after = await listingStates(BYSTANDERS);
		const suspended = Object.entries(after).filter(([, s]) => s?.state === "suspended").map(([u]) => u);
		record("A7", suspended.length === 0 ? "pass" : "fail", { part: "outage > interval", during, after });
		assert.deepEqual(suspended, []);
	});

	await t.test("provider loses its tokens (mass refusal): hold, nobody suspended (Q10)", async () => {
		const tokens = await refreshTokens({ page_size: "200" });
		for (const tok of tokens) await ak("DELETE", `/oauth2/refresh_tokens/${tok.id ?? tok.pk}/`).catch(() => null);
		await sleep(12 * 60_000);
		const states = await listingStates([...BYSTANDERS, "olga"]);
		const listing = await oidcListing();
		const held = (listing.events ?? []).filter((e) => /held/.test(e.action ?? e.event ?? "")).length;
		const suspended = Object.entries(states).filter(([, s]) => s?.state === "suspended").map(([u]) => u);
		const logs = appLogs().split("\n").filter((l) => /holding suspensions/i.test(l)).slice(-3);
		record("A7", suspended.length === 0 ? "pass" : "fail", { part: "Q10 mass refusal hold", deletedTokens: tokens.length, states, heldEvents: held, logs });
		assert.deepEqual(suspended, [], "mass refusal suspends nobody");
	});
});
