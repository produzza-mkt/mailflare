// B12 + B15. Tenancy on: tenants created by the CLI inside the container, setup links completed in a browser,
// HEALTHCHECK healthy with no tenant matching loopback. Then IMAP/submission over real TLS for both tenants on the one
// listener (imaplib, swaks), crossed credentials, and mail from A to B through A's outbound (the sink), not short-circuited.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appHealth, cx, cxJson, docker, mailpitSearch, rawHttp, record, secrets, web } from "../lib/stack.mjs";
import { TENANTS, bootTenancy, seedTenant, tcli, tenantAdmin } from "../lib/tenancy.mjs";
import { appPassword, eventually, inbox } from "../lib/world.mjs";

test("B12 tenants by CLI, setup links in a browser, health", { timeout: 900_000 }, async () => {
	docker(["volume", "rm", "-f", "mfe2e-tenancy"], { allowFail: true });
	const boot = await bootTenancy();
	const healthWithTenants = appHealth();
	const list = tcli(["list"]).out;
	const unknown = await web({ host: "nobody.example", path: "/" });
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
