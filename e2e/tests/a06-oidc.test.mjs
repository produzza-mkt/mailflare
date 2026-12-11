// A6. OIDC in a real browser (headless Chromium) against Authentik: sign-in and binding, auto-provision on/off,
// OIDC_DISABLE_PASSWORD_LOGIN, step-up at the provider for an app password (then used by an IMAP client), API key and
// MCP key, `sub` binding (same email, other subject refused), slow provider and provider down.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cxJson, ensureProviderProxy, record, secrets, toxi, web } from "../lib/stack.mjs";
import { ensureUser } from "../lib/authentik.mjs";
import { ADMIN, DOMAIN, HOST, ensureSingle, sql } from "../lib/world.mjs";
import { xfail } from "../lib/xfail.mjs";

const browser = (args, timeout = 180_000) => cxJson(["node", "/e2e/scripts/browser.mjs", JSON.stringify(args)], { timeout, allowFail: true });
const PW = () => secrets().USER_PASSWORD;

test("A6 OIDC browser flows", { timeout: 2_400_000 }, async (t) => {
	await ensureProviderProxy();
	await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1" } });
	const akAlice = await ensureUser({ username: "alice", email: `alice@${DOMAIN}`, name: "Alice", password: PW() });

	await t.test("sign-in binds the existing account", async () => {
		const r = browser({ op: "login", appHost: HOST, user: "alice", pass: PW() });
		const binding = sql(`select i.issuer, i.subject, u.email from oidc_identities i join users u on u.id = i.user_id where u.email = 'alice@${DOMAIN}'`);
		record("A6", r.ok && binding.length === 1 ? "pass" : "fail", { part: "sign-in + binding", r, binding });
		assert.ok(r.ok, JSON.stringify(r));
		assert.equal(binding.length, 1);
	});

	await t.test("auto-provision on creates the account", async () => {
		await ensureUser({ username: "frank", email: `frank@${DOMAIN}`, name: "Frank", password: PW() });
		const r = browser({ op: "login", appHost: HOST, user: "frank", pass: PW() });
		const row = sql(`select email, role from users where email = 'frank@${DOMAIN}'`);
		record("A6", r.ok && row.length === 1 ? "pass" : "fail", { part: "auto-provision on", r: { ok: r.ok, me: r.me, alert: r.alert, consent: r.consentPrompt }, row });
		assert.ok(r.ok && row.length === 1, JSON.stringify(r));
	});

	await t.test("auto-provision off refuses an unknown person", async () => {
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "0" } });
		await ensureUser({ username: "grace", email: `grace@${DOMAIN}`, name: "Grace", password: PW() });
		const r = browser({ op: "login", appHost: HOST, user: "grace", pass: PW() });
		const row = sql(`select email from users where email = 'grace@${DOMAIN}'`);
		// A refusal only counts if the person really passed the provider and the app refused for the right reason.
		const good = !r.ok && row.length === 0 && r.reachedProvider && r.ssoError === "no_account";
		record("A6", good ? "pass" : "fail", { part: "auto-provision off", ok: r.ok, reachedProvider: r.reachedProvider, ssoError: r.ssoError, alert: r.alert, finalUrl: r.finalUrl, row });
		assert.ok(good, JSON.stringify(r));
	});

	await t.test("same email, different sub is refused", async () => {
		await ensureUser({ username: "alice-impostor", email: `alice@${DOMAIN}`, name: "Alice Impostor", password: PW() });
		const r = browser({ op: "login", appHost: HOST, user: "alice-impostor", pass: PW() });
		const good = !r.ok && r.reachedProvider && r.ssoError === "wrong_account";
		record("A6", good ? "pass" : "fail", { part: "sub binding", ok: r.ok, reachedProvider: r.reachedProvider, ssoError: r.ssoError, alert: r.alert, finalUrl: r.finalUrl, me: r.me, steps: r.steps });
		assert.ok(good, `impostor must pass the provider and be refused with wrong_account: ${JSON.stringify(r)}`);
	});

	await t.test("OIDC_DISABLE_PASSWORD_LOGIN: users lose password sign-in, the primary admin keeps it", async () => {
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1", OIDC_DISABLE_PASSWORD_LOGIN: "1" } });
		const user = await web({ host: HOST, method: "POST", path: "/api/auth/login", body: { email: `bob@${DOMAIN}`, password: PW() }, headers: { Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" } });
		const admin = await web({ host: HOST, method: "POST", path: "/api/auth/login", body: { email: ADMIN, password: secrets().ADMIN_PASSWORD }, headers: { Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" } });
		const r = browser({ op: "login", appHost: HOST, user: "alice", pass: PW() });
		record("A6", user.status >= 400 && admin.status === 200 && r.ok ? "pass" : "fail", { part: "disable password login", userStatus: user.status, userBody: user.text.slice(0, 200), adminStatus: admin.status, ssoStillWorks: r.ok ?? false, browserError: r.error, navTail: (r.steps ?? []).slice(-4), loginPageShowsPasswordForm: r.passwordFormVisible, ssoButton: r.ssoButton });
		assert.ok(user.status >= 400, "ordinary user password login refused");
		assert.equal(admin.status, 200, "primary admin keeps password login");
		assert.ok(r.ok);
	});

	await t.test("D-STEPUP-BCL: step-up with back-channel logout on ends the user's own session", async () => {
		// Authentik ends the previous provider session when the user re-authenticates (prompt=login) and sends a logout
		// token for its sid; the app then closes the very session that is completing the step-up (handover 401).
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1", OIDC_BACKCHANNEL_LOGOUT: "1" } });
		const jtis = sql("select count(*) n from oidc_logout_jtis")[0].n;
		const r = browser({ op: "stepup", appHost: HOST, user: "frank", pass: PW(), action: "app_password.create", protocols: ["imap"] }, 240_000);
		const logoutTokens = sql("select count(*) n from oidc_logout_jtis")[0].n - jtis;
		record("A6", "observed", { part: "step-up with back-channel logout on", handover: r.handoverStatus, create: r.createStatus, logoutTokensDuringStepUp: logoutTokens, navTail: (r.steps ?? []).slice(-5) });
		await xfail("D-STEPUP-BCL: provider step-up fails (session closed by the provider's logout token) when OIDC_BACKCHANNEL_LOGOUT=1", "A6", () => assert.equal(r.createStatus, 200, JSON.stringify({ handover: r.handoverStatus, logoutTokens })));
	});

	await t.test("step-up at the provider (back-channel logout off): IMAP app password by an SSO user, used by imaplib; API key; MCP key", async () => {
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1", OIDC_BACKCHANNEL_LOGOUT: "0" } });
		const r = browser({ op: "stepup", appHost: HOST, user: "frank", pass: PW(), action: "app_password.create", protocols: ["imap"] }, 240_000);
		const imap = r.key ? cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", `frank@${DOMAIN}`, r.key]) : { ok: false };
		const api = browser({ op: "stepup", appHost: HOST, user: "frank", pass: PW(), action: "api_key.create" }, 240_000);
		const mcp = browser({ op: "stepup", appHost: HOST, user: "frank", pass: PW(), action: "api_key.create", mcp: true }, 240_000);
		record("A6", r.createStatus === 200 && imap.ok && api.createStatus === 200 && mcp.createStatus === 200 ? "pass" : "fail", {
			part: "step-up", appPassword: { available: r.available, prompt: r.promptLogin, maxAge: r.maxAge, reauth: r.reauthenticated, handover: r.handoverStatus, create: r.createStatus, err: r.createError ?? r.error, steps: r.steps }, imapLoginWithIt: imap,
			apiKey: { create: api.createStatus, err: api.createError ?? api.error }, mcpKey: { create: mcp.createStatus, err: mcp.createError ?? mcp.error },
		});
		assert.equal(r.createStatus, 200, JSON.stringify(r));
		assert.ok(imap.ok, `imap with SSO-created app password: ${JSON.stringify(imap)}`);
		assert.equal(api.createStatus, 200, JSON.stringify(api));
		assert.equal(mcp.createStatus, 200, JSON.stringify(mcp));
	});

	await t.test("slow provider and provider down (app side only, via toxiproxy)", async () => {
		await ensureSingle({ env: { OIDC_AUTO_PROVISION: "1" } });
		const results = {};
		for (const ms of [3000, 12000]) {
			await toxi("POST", "/proxies/authentik/toxics", { name: "lat", type: "latency", stream: "downstream", attributes: { latency: ms, jitter: 0 } });
			const t0 = Date.now();
			const r = browser({ op: "login", appHost: HOST, user: "alice", pass: PW(), timeout: 90_000 }, 300_000);
			results[`latency${ms}`] = { ok: r.ok, seconds: (Date.now() - t0) / 1000, alert: r.alert, error: r.error, finalUrl: r.finalUrl };
			await toxi("DELETE", "/proxies/authentik/toxics/lat");
		}
		await toxi("POST", "/proxies/authentik", { enabled: false });
		const t0 = Date.now();
		const down = browser({ op: "login", appHost: HOST, user: "alice", pass: PW() }, 300_000);
		results.down = { ok: down.ok, seconds: (Date.now() - t0) / 1000, alert: down.alert, error: down.error, finalUrl: down.finalUrl, ssoButton: down.ssoButton };
		const admin = await web({ host: HOST, method: "POST", path: "/api/auth/login", body: { email: ADMIN, password: secrets().ADMIN_PASSWORD }, headers: { Origin: `https://${HOST}`, "Sec-Fetch-Site": "same-origin" } });
		results.adminPasswordWhileDown = admin.status;
		await toxi("POST", "/proxies/authentik", { enabled: true });
		record("A6", "observed", { part: "slow/down provider", results });
		assert.equal(admin.status, 200, "password sign-in still works while the provider is down");
		assert.ok(!down.ok, "SSO cannot succeed while the provider is unreachable");
	});
	void akAlice;
});
