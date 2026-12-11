// B12 + B15. Tenancy on: tenants created by the CLI inside the container, setup links completed in a browser,
// HEALTHCHECK healthy with no tenant matching loopback. Then IMAP/submission over real TLS for both tenants on the one
// listener (imaplib, swaks), crossed credentials, and mail from A to B through A's outbound (the sink), not short-circuited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appHealth, compose, cx, cxJson, docker, mailpitSearch, rawHttp, record, secrets, web } from "../lib/stack.mjs";
import { TENANTS, bootTenancy, seedTenant, tcli, tenantAdmin } from "../lib/tenancy.mjs";
import { appPassword, eventually, inbox } from "../lib/world.mjs";

test("B12 tenants by CLI, setup links in a browser, health", { timeout: 900_000 }, async () => {
	compose(["rm", "-sf", "app"], { allowFail: true }); // the volume cannot be removed while a container uses it
	docker(["volume", "rm", "-f", "mfe2e-tenancy"], { allowFail: true });
	const boot = await bootTenancy();
	const healthWithTenants = appHealth();
	const list = tcli(["list"]).out;
	// Caddy has no certificate for an unknown name, so ask the app directly (plain HTTP port) with that Host.
	const unknown = await rawHttp({ host: "nobody.example", path: "/" });
	const ip = await rawHttp({ host: "127.0.0.1", path: "/api/setup/status" });
	const res = {};
	for (const key of Object.keys(TENANTS)) {
		const b = boot[key].browser;
		res[key] = { link: !!boot[key].link, landed: b.landed, setupFormVisible: b.setupFormVisible, register: b.registerStatus, error: b.registerError ?? b.error };
		await seedTenant(key);
	}
	record("B12", Object.values(res).every((r) => r.register === 200) && healthWithTenants === "healthy" ? "pass" : "fail", { boot: res, healthWithTenants, list: list.split("\n").slice(0, 6), unknownHost: unknown.status, ipLiteralFromHost: ip.status });
	assert.ok(Object.values(res).every((r) => r.register === 200), JSON.stringify(res));
	assert.equal(healthWithTenants, "healthy");
	assert.equal(unknown.status, 404);
});

test("B15 IMAP/submission for both tenants on one listener; A->B goes through A's outbound", { timeout: 900_000 }, async () => {
	const pw = secrets().ADMIN_PASSWORD;
	const keys = {};
	for (const key of Object.keys(TENANTS)) {
		const admin = await tenantAdmin(key);
		keys[key] = (await appPassword(admin, pw, ["imap", "submission"])).key;
	}
	const A = TENANTS.alpha;
	const B = TENANTS.beta;
	const imapA = cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", `admin@${A.domain}`, keys.alpha]);
	const imapB = cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", `admin@${B.domain}`, keys.beta]);
	const crossed = cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", `admin@${B.domain}`, keys.alpha]);
	const subject = `b15 a-to-b ${Date.now().toString(36)}`;
	const s = cx(["swaks", "--server", "mx.e2e.test", "--port", "465", "--tls-on-connect", "--auth", "PLAIN", "--auth-user", `admin@${A.domain}`, "--auth-password", keys.alpha, "--from", `admin@${A.domain}`, "--to", `admin@${B.domain}`, "--header", `Subject: ${subject}`, "--body", "from A to B"], { allowFail: true });
	const atSink = await eventually(async () => (await mailpitSearch(`subject:"${subject}"`)).length || null, 45_000, 1000);
	await new Promise((r) => setTimeout(r, 5000));
	const bAdmin = await tenantAdmin("beta");
	const inB = (await inbox(bAdmin)).messages.some((m) => m.subject === subject);
	const crossSend = cx(["swaks", "--server", "mx.e2e.test", "--port", "465", "--tls-on-connect", "--auth", "PLAIN", "--auth-user", `admin@${A.domain}`, "--auth-password", keys.alpha, "--from", `admin@${B.domain}`, "--to", "x@sink.example", "--body", "spoof"], { allowFail: true });
	record("B15", imapA.ok && imapB.ok && !crossed.ok && atSink && !inB && crossSend.status !== 0 ? "pass" : "fail", { imapA, imapB, crossedLogin: crossed, submissionExit: s.status, arrivedAtSink: !!atSink, shortCircuitedIntoB: inB, sendAsOtherTenantExit: crossSend.status });
	assert.ok(imapA.ok && imapB.ok, "both tenants log in on the one IMAP listener");
	assert.ok(!crossed.ok, "A's app password does not open B");
	assert.ok(atSink, "A->B left through the sink");
	assert.ok(!inB, "not short-circuited into B");
});

// B14 (partial, against the container): the surfaces a person can reach from one tenant aimed at the other. Not the
// full matrix of the in-process leak suite (B13 runs that suite against the image); these are the externally reachable
// ones: session cookie, JMAP, CalDAV/CardDAV, signed inbound webhook, SMTP inbound to the other's domain, admin API.
test("B14 cross-tenant surfaces (partial)", { timeout: 900_000 }, async () => {
	const A = TENANTS.alpha;
	const B = TENANTS.beta;
	const s = secrets();
	const aAdmin = await tenantAdmin("alpha");
	const bAdmin = await tenantAdmin("beta");
	const { key: aKey } = await appPassword(aAdmin, s.ADMIN_PASSWORD, ["jmap"], { name: "b14 jmap" });
	const davProto = (await aAdmin.json("GET", "/api/app-passwords")).availableProtocols.find((p) => /dav|calendar/i.test(p));
	const aDav = davProto ? (await appPassword(aAdmin, s.ADMIN_PASSWORD, [davProto], { name: "b14 dav" })).key : null;
	const out = {};
	// A's session cookie presented on B's host.
	out.cookieOnOtherHost = (await web({ host: B.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${aAdmin.token}` } })).status;
	out.cookieOnOwnHost = (await web({ host: A.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${aAdmin.token}` } })).status;
	out.adminApiOnOtherHost = (await web({ host: B.host, path: "/api/accounts", headers: { Cookie: `ep_session=${aAdmin.token}` } })).status;
	// A's JMAP app password on B's host (and on A's, as control).
	const { jmapSession } = await import("../lib/jmap.mjs");
	out.jmapOwn = (await jmapSession(`admin@${A.domain}`, aKey, A.host)).status;
	out.jmapOther = (await jmapSession(`admin@${A.domain}`, aKey, B.host)).status;
	// DAV with A's key at B's host.
	if (aDav) {
		const basic = `Basic ${Buffer.from(`admin@${A.domain}:${aDav}`).toString("base64")}`;
		const propfind = (host) => web({ host, method: "PROPFIND", path: "/dav/", headers: { Authorization: basic, Depth: "0", "Content-Type": "application/xml" }, body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><current-user-principal/></prop></propfind>' }).then((r) => r.status);
		out.davOwn = await propfind(A.host);
		out.davOther = await propfind(B.host);
	}
	// Inbound webhook signed with A's secret, posted to B's host for a B recipient.
	const { deliverWebhook, rawMessage } = await import("../lib/world.mjs");
	const wsubj = `b14 webhook ${Date.now().toString(36)}`;
	const raw = rawMessage({ from: "x@sender.example", to: `admin@${B.domain}`, subject: wsubj });
	out.webhookWithOtherSecret = (await deliverWebhook({ host: B.host, from: "x@sender.example", to: `admin@${B.domain}`, raw, secret: `${s.WEBHOOK_SECRET}-alpha` })).status;
	out.webhookWithOwnSecret = (await deliverWebhook({ host: B.host, from: "x@sender.example", to: `admin@${B.domain}`, raw: rawMessage({ from: "x@sender.example", to: `admin@${B.domain}`, subject: `${wsubj} own` }), secret: `${s.WEBHOOK_SECRET}-beta` })).status;
	// Webhook on A's host for a B recipient (domain not A's).
	out.webhookOwnHostForeignRecipient = (await deliverWebhook({ host: A.host, from: "x@sender.example", to: `admin@${B.domain}`, raw: rawMessage({ from: "x@sender.example", to: `admin@${B.domain}`, subject: `${wsubj} via A` }), secret: `${s.WEBHOOK_SECRET}-alpha` })).status;
	await new Promise((r) => setTimeout(r, 3000));
	const bSubjects = (await inbox(bAdmin)).messages.map((m) => m.subject);
	const aSubjects = (await inbox(aAdmin)).messages.map((m) => m.subject);
	out.bGotOtherSecret = bSubjects.includes(wsubj);
	out.bGotOwnSecret = bSubjects.includes(`${wsubj} own`);
	out.viaAlandedInB = bSubjects.includes(`${wsubj} via A`);
	out.viaAlandedInA = aSubjects.includes(`${wsubj} via A`);
	const ok = out.cookieOnOtherHost === 401 && out.cookieOnOwnHost === 200 && [401, 403].includes(out.adminApiOnOtherHost)
		&& out.jmapOwn === 200 && out.jmapOther === 401 && (!aDav || (out.davOwn === 207 && out.davOther === 401))
		&& !out.bGotOtherSecret && out.bGotOwnSecret && !out.viaAlandedInB && !out.viaAlandedInA;
	record("B14", ok ? "pass" : "fail", { partial: true, ...out });
	assert.ok(ok, JSON.stringify(out));
});
