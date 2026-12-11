// Cross-tenant tests for tenant lifecycle and mail-domain claims, black-box against the built server
// (dist/server.mjs, tenancy on). Destructive (suspends tenant A), so it boots its own world.
//
// Run: node --test tests/tenant-leak-lifecycle.test.mjs   (skips when dist/server.mjs is not built)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";
import { domainToASCII } from "node:url";
import { bootWorld, eventually, http, imapConnect, rawMessage, root, skipReason, sleep, smtpDeliver, submissionConnect } from "./helpers/tenant-leak-world.mjs";

const require = createRequire(`${root}/package.json`);

let world;
let A;
let B;
let realtimeAfterSuspend = null;
let imapAfterSuspend = null;

const addDomain = (t, hostname) => t.admin.post("/api/domains", { hostname, skipDns: true });

describe("tenant leak: lifecycle and domain claims", { skip: skipReason, timeout: 600_000 }, () => {
	before(async () => {
		// B also holds corp.beta.test, so A can try to claim its parent beta.test.
		// B also answers on an HTTP host that is not one of its mail domains, to test host-versus-domain collisions.
		world = await bootWorld({ configure: (cli) => { cli(["domain", "add", "beta", "corp.beta.test"]); cli(["host", "add", "beta", "webmail.beta-corp.test"]); } });
		A = world.a;
		B = world.b;
	}, { timeout: 300_000 });
	after(async () => {
		await world?.stop();
	});

	describe("mail domain claims", () => {
		test("A cannot claim B's domain in any spelling", async () => {
			for (const hostname of [B.domain, B.domain.toUpperCase(), `${B.domain}.`, ` ${B.domain} `, "corp.beta.test", "CORP.BETA.TEST"]) {
				const res = await addDomain(A, hostname);
				assert.equal(res.status, 400, `${hostname}: ${res.status} ${res.text}`);
			}
			const unicode = await addDomain(B, "bücher-b.test");
			assert.equal(unicode.status, 200, unicode.text);
			for (const hostname of [domainToASCII("bücher-b.test"), "BÜCHER-B.test"]) {
				assert.equal((await addDomain(A, hostname)).status, 400, hostname);
			}
		});

		test("ISOLATION GAP: A can claim a subdomain of B's mail domain; A then answers its IMAP/submission logins and, where DNS points here, autoconfig/autodiscover/inbound mail under B's domain", async () => {
			// Inside one install the app refuses a parent or subdomain of another account's domain
			// ("A parent domain or subdomain is already registered to another account"); across tenants it must too.
			const res = await addDomain(A, `sub.${B.domain}`);
			let servedByA = null;
			if (res.status === 200) {
				const id = res.json().domain.id;
				await A.admin.req("PATCH", `/api/domains/${id}`, { body: { dnsSkipped: false } });
				const served = [];
				for (const host of [`autoconfig.sub.${B.domain}`, `autodiscover.sub.${B.domain}`, `mta-sts.sub.${B.domain}`]) {
					const res = await http(world.port, { host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
					if (res.status === 200) served.push(host);
				}
				const rcpt = await smtpDeliver(world.server.ports.smtp, { from: "s@sender.example", to: `anyone@sub.${B.domain}`, raw: rawMessage({ from: "s@sender.example", to: `anyone@sub.${B.domain}`, subject: "to sub" }) });
				servedByA = `A's app (A's session valid) on: ${served.join(", ") || "none"}; inbound RCPT for sub.${B.domain}: ${rcpt.rcpt[0].code}`;
			}
			assert.equal(res.status, 400, `A claimed sub.${B.domain}: ${res.status} ${res.text.slice(0, 200)}${servedByA ? `; ${servedByA}` : ""}`);
		});

		test("ISOLATION GAP (inferred from the in-install rule, no effect on B shown): A can claim the parent domain of a domain B holds", async () => {
			const res = await addDomain(A, "beta.test");
			assert.equal(res.status, 400, `A claimed beta.test while B holds corp.beta.test: ${res.status} ${res.text.slice(0, 200)}`);
		});

		test("A claiming B's web host name as a mail domain does not take over that host", async (t) => {
			const claim = await addDomain(A, "webmail.beta-corp.test");
			t.diagnostic(`A adds mail domain webmail.beta-corp.test (B's HTTP host): ${claim.status} ${claim.text.slice(0, 120)}`);
			const res = await http(world.port, { host: "webmail.beta-corp.test", path: "/api/auth/me", headers: { Cookie: `ep_session=${B.admin.token}` } });
			assert.equal(res.status, 200, "B's host no longer serves B");
			const autoconfig = await http(world.port, { host: "autoconfig.webmail.beta-corp.test", path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
			t.diagnostic(`autoconfig.webmail.beta-corp.test with A's session: ${autoconfig.status} (200 means A's app answers there)`);
		});
	});

	describe("suspension", () => {
		test("suspending A cuts A's open sessions, leaves B alone, and defers only A's inbound mail", async (t) => {
			const WebSocket = require("ws");
			const ws = new WebSocket(`ws://127.0.0.1:${world.port}/api/realtime`, { headers: { Host: A.host, Origin: `http://${A.host}`, Cookie: `ep_session=${A.admin.token}` } });
			const wsMessages = [];
			let wsClosedAt = null;
			ws.on("message", (data) => wsMessages.push(data.toString()));
			ws.on("close", () => { wsClosedAt = Date.now(); });
			await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });

			const imap = await imapConnect(world.server.ports.imap);
			await imap.greeting();
			assert.equal((await imap.login(`admin@${A.domain}`, A.appPassword)).status, "OK");
			await imap.cmd("SELECT INBOX");
			imap.write("i1 IDLE\r\n");
			await imap.expect("+ ");

			const submission = await submissionConnect(world.server.ports.submission);
			await submission.reply();
			await submission.cmd("EHLO client.example");
			assert.equal((await submission.authPlain(`admin@${A.domain}`, A.appPassword)).code, 235);

			const suspendedAt = Date.now();
			world.cli(["suspend", A.id]);

			const httpA = await http(world.port, { host: A.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
			assert.equal(httpA.status, 503);
			for (const needle of [A.id, B.id, A.domain, B.domain, "tenants"]) assert.ok(!httpA.text.includes(needle), `503 body names ${needle}`);
			assert.equal((await http(world.port, { host: B.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${B.admin.token}` } })).status, 200);

			const delivery = await smtpDeliver(world.server.ports.smtp, { from: "s@sender.example", to: [`admin@${A.domain}`, `admin@${B.domain}`], raw: rawMessage({ from: "s@sender.example", to: `admin@${B.domain}`, subject: "During A's suspension" }) });
			assert.deepEqual(delivery.rcpt.map((r) => r.code), [451, 250]);
			assert.equal(delivery.end.code, 250);

			const freshImap = await imapConnect(world.server.ports.imap);
			await freshImap.greeting();
			assert.equal((await freshImap.login(`admin@${A.domain}`, A.appPassword)).status, "NO");
			assert.equal((await freshImap.login(`admin@${B.domain}`, B.appPassword)).status, "OK");
			freshImap.end();

			assert.equal((await submission.cmd(`MAIL FROM:<admin@${A.domain}>`, 10_000)).code, 421, "A's open submission session still sends");
			submission.end();

			// The open IMAP session: leave IDLE and keep reading until the server stops answering with A's data.
			// Documented: "open IMAP sessions end at their next credential check"; measured here, not assumed.
			imap.write("DONE\r\n");
			let lastOk = null;
			let ending = "still answering OK after 40 s";
			while (Date.now() - suspendedAt < 40_000) {
				try {
					const res = await imap.cmd("UID FETCH 1:* (BODY.PEEK[HEADER.FIELDS (SUBJECT)])", { ms: 10_000 });
					for (const needle of ["tenants", "TenantContext", "dist\\", "server.mjs"]) assert.ok(!res.text.includes(needle), `post-suspend IMAP answer leaks ${needle}: ${res.text}`);
					if (res.status !== "OK") { ending = `${res.status} ${res.detail}`; break; }
					lastOk = Date.now() - suspendedAt;
				} catch {
					ending = "connection closed";
					break;
				}
				await sleep(1000);
			}
			imapAfterSuspend = { lastOk, ending };
			t.diagnostic(`open IMAP session of A after suspend: last OK read at ${lastOk ?? "never"} ms, then: ${ending}`);
			imap.end();

			// "A suspended tenant's background jobs and runtime stop within about 15 seconds": its realtime socket too.
			await eventually(() => wsClosedAt !== null, { ms: 30_000, every: 500 });
			t.diagnostic(`realtime socket of A: ${wsClosedAt === null ? "still open 30 s after suspend" : `closed after ${wsClosedAt - suspendedAt} ms`}`);
			realtimeAfterSuspend = wsClosedAt === null ? "open" : `closed after ${wsClosedAt - suspendedAt} ms`;

			world.cli(["activate", A.id]);
			assert.ok(await eventually(async () => (await http(world.port, { host: A.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } })).status === 200, { ms: 30_000 }));
			ws.close();
			// Right after activation, interleaved requests of both tenants each get their own.
			const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => {
				const t = i % 2 ? B : A;
				return http(world.port, { host: t.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${t.admin.token}` } }).then((res) => (res.json()?.user?.email === `admin@${t.domain}` ? null : `${t.host}: ${res.status}`));
			}));
			assert.deepEqual(burst.filter(Boolean), []);
		});

		test("LIFECYCLE (not a leak): A's open IMAP session stops serving A's mail within 20 s of suspension (the runtime stops within about 15 s)", () => {
			assert.notEqual(imapAfterSuspend, null, "the suspension test did not run");
			assert.ok(imapAfterSuspend.lastOk === null || imapAfterSuspend.lastOk < 20_000, `last OK read ${imapAfterSuspend.lastOk} ms after suspend, then ${imapAfterSuspend.ending}`);
		});

		test("LIFECYCLE (not a leak): A's open realtime WebSocket is closed when A is suspended", () => {
			assert.notEqual(realtimeAfterSuspend, null, "the suspension test did not run");
			assert.notEqual(realtimeAfterSuspend, "open", "A's realtime WebSocket stayed open 30 s into the suspension");
		});
	});
});
