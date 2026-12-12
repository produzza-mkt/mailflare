// Cross-tenant tests for tenant lifecycle and mail-domain claims, black-box against the built server
// (dist/server.mjs, tenancy on). Destructive (suspends tenant A), so it boots its own world.
//
// Run: node --test tests/tenant-leak-lifecycle.test.mjs   (skips when dist/server.mjs is not built)
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";
import { domainToASCII } from "node:url";
import { cpSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PASSWORD, bootServer, dockerImage, bootWorld, contextErrors, eventually, http, imapConnect, login, openSetup, rawMessage, root, skipReason, sleep, smtpDeliver, submissionConnect } from "./helpers/tenant-leak-world.mjs";

const require = createRequire(`${root}/package.json`);

let world;
let A;
let B;
let realtimeAfterSuspend = null;
let imapAfterSuspend = null;
let eventStreamAfterSuspend = null;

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
			// rc2 A5: a tenant's app adds only a domain the operator assigned to it.
			world.cli(["domain", "add", B.id, domainToASCII("bücher-b.test")]);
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

		test("A cannot claim B's web host name (or its parent or a child of it) as a mail domain, so autoconfig.<B's host> never serves A", async () => {
			for (const hostname of ["webmail.beta-corp.test", "beta-corp.test", "x.webmail.beta-corp.test"]) {
				const claim = await addDomain(A, hostname);
				assert.equal(claim.status, 400, `A adds mail domain ${hostname} (related to B's HTTP host): ${claim.status} ${claim.text.slice(0, 120)}`);
			}
			const res = await http(world.port, { host: "webmail.beta-corp.test", path: "/api/auth/me", headers: { Cookie: `ep_session=${B.admin.token}` } });
			assert.equal(res.status, 200, "B's host no longer serves B");
			for (const prefix of ["autoconfig", "autodiscover", "mta-sts"]) {
				const served = await http(world.port, { host: `${prefix}.webmail.beta-corp.test`, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
				assert.notEqual(served.status, 200, `${prefix}.webmail.beta-corp.test answers with A's app`);
			}
		});

		test("the operator CLI refuses cross-tenant parent/child claims of domains and hosts unless forced", async () => {
			const refused = (args) => assert.throws(() => world.cli(args), /another tenant/, args.join(" "));
			refused(["domain", "add", A.id, `sub.${B.domain}`]);
			refused(["domain", "add", A.id, "beta.test"]);
			refused(["domain", "add", A.id, "webmail.beta-corp.test"]);
			refused(["host", "add", A.id, `mail.${B.domain}`]);
			refused(["host", "add", A.id, `mta-sts.${B.domain}`]);
			// The operator may force it (a deliberate split of a zone between tenants), and release it again.
			assert.match(world.cli(["domain", "add", A.id, `forced.${B.domain}`, "--force"]), /now belongs to tenant alpha/);
			assert.match(world.cli(["domain", "remove", A.id, `forced.${B.domain}`]), /released/);
		});

	});

	describe("setup links", () => {
		test("a setup link expires, and setup-link issues a new one that replaces it", async () => {
			const created = world.cli(["create", "delta", "--host", "d.test", "--setup-valid", "0.0008"]);
			const first = created.match(/__mailflare_setup=([A-Za-z0-9_-]+)/)?.[1];
			assert.ok(first, created);
			assert.match(created, /expires/i);
			await sleep(4000);
			const expired = await openSetup(world.port, "d.test", first);
			assert.equal(expired.status, 404, "an expired setup link still opens setup");
			const reissued = world.cli(["setup-link", "delta", "--host", "d.test", "--valid", "1"]).match(/__mailflare_setup=([A-Za-z0-9_-]+)/)?.[1];
			assert.ok(reissued);
			const fresh = await openSetup(world.port, "d.test", reissued);
			assert.equal(fresh.status, 303, "the re-issued link does not work");
			assert.equal((await openSetup(world.port, "d.test", first)).status, 404, "the old link works again");
			assert.equal((await http(world.port, { host: "d.test", path: `/?__mailflare_setup=${reissued}` })).status, 404, "a token in the query string opens setup (rc2 B4)");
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

			// A JMAP event stream (server-sent events) of A: a long-lived HTTP response that must end with the tenant.
			let sseClosedAt = null;
			const sse = await new Promise((resolve, reject) => {
				const req = httpRequest({ host: "127.0.0.1", port: world.port, path: "/jmap/eventsource?types=*&closeafter=no&ping=10", headers: { Host: A.host, Accept: "text/event-stream", Authorization: `Basic ${Buffer.from(`admin@${A.domain}:${A.appPassword}`).toString("base64")}` }, agent: false, setHost: false }, (res) => {
					res.on("data", () => {});
					res.on("close", () => { sseClosedAt ??= Date.now(); });
					res.on("error", () => { sseClosedAt ??= Date.now(); });
					resolve({ req, status: res.statusCode });
				});
				req.on("error", reject);
				req.end();
			});
			assert.equal(sse.status, 200, "A's JMAP event stream did not open");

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
			let transcript = "";
			while (Date.now() - suspendedAt < 40_000) {
				try {
					const res = await imap.cmd("UID FETCH 1:* (BODY.PEEK[HEADER.FIELDS (SUBJECT)])", { ms: 10_000 });
					transcript += res.text;
					for (const needle of ["tenants", "TenantContext", "dist\\", "server.mjs"]) assert.ok(!res.text.includes(needle), `post-suspend IMAP answer leaks ${needle}: ${res.text}`);
					if (res.status !== "OK") { ending = `${res.status} ${res.detail}`; break; }
					lastOk = Date.now() - suspendedAt;
				} catch {
					ending = "connection closed";
					break;
				}
				await sleep(1000);
			}
			transcript += imap.buffer;
			imapAfterSuspend = { lastOk, ending, bye: /\* BYE/.test(transcript), serverbug: /SERVERBUG|Internal error/.test(transcript) };
			t.diagnostic(`open IMAP session of A after suspend: last OK read at ${lastOk ?? "never"} ms, then: ${ending}; BYE seen: ${imapAfterSuspend.bye}`);
			imap.end();

			// "A suspended tenant's background jobs and runtime stop within about 15 seconds": its realtime socket too.
			await eventually(() => wsClosedAt !== null && sseClosedAt !== null, { ms: 30_000, every: 500 });
			t.diagnostic(`realtime socket of A: ${wsClosedAt === null ? "still open 30 s after suspend" : `closed after ${wsClosedAt - suspendedAt} ms`}`);
			t.diagnostic(`JMAP event stream of A: ${sseClosedAt === null ? "still open 30 s after suspend" : `closed after ${sseClosedAt - suspendedAt} ms`}`);
			realtimeAfterSuspend = wsClosedAt === null ? "open" : `closed after ${wsClosedAt - suspendedAt} ms`;
			eventStreamAfterSuspend = sseClosedAt === null ? "open" : `closed after ${sseClosedAt - suspendedAt} ms`;
			sse.req.destroy();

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

		test("LIFECYCLE (not a leak): A's open IMAP session stops serving A's mail within 20 s of suspension and ends with a clean BYE", () => {
			assert.notEqual(imapAfterSuspend, null, "the suspension test did not run");
			assert.ok(imapAfterSuspend.lastOk === null || imapAfterSuspend.lastOk < 20_000, `last OK read ${imapAfterSuspend.lastOk} ms after suspend, then ${imapAfterSuspend.ending}`);
			assert.equal(imapAfterSuspend.serverbug, false, `the session ended with an internal error: ${imapAfterSuspend.ending}`);
			assert.equal(imapAfterSuspend.bye, true, `no * BYE before the session ended: ${imapAfterSuspend.ending}`);
		});

		test("LIFECYCLE (not a leak): A's open realtime WebSocket is closed when A is suspended", () => {
			assert.notEqual(realtimeAfterSuspend, null, "the suspension test did not run");
			assert.notEqual(realtimeAfterSuspend, "open", "A's realtime WebSocket stayed open 30 s into the suspension");
		});

		test("LIFECYCLE (not a leak): A's open JMAP event stream is closed when A is suspended", () => {
			assert.notEqual(eventStreamAfterSuspend, null, "the suspension test did not run");
			assert.notEqual(eventStreamAfterSuspend, "open", "A's JMAP event stream stayed open 30 s into the suspension");
		});

		test("config set, then suspend and activate back to back: the runtime is torn down and reopened with the new setting", async () => {
			const plan = async () => (await A.admin.json("GET", "/api/licenses")).license.plan;
			assert.equal(await plan(), "pro");
			const mark = world.server.log().length;
			world.cli(["config", "set", A.id, "MAILFLARE_LICENSE_PLAN=team"]);
			world.cli(["suspend", A.id]);
			world.cli(["activate", A.id]);
			const live = await eventually(async () => {
				const res = await A.admin.get("/api/licenses");
				return res.status === 200 && res.json()?.license?.plan === "team";
			}, { ms: 30_000 });
			const log = world.server.since(mark);
			assert.ok(live, `the new plan never applied; log since: ${log.slice(-1500)}`);
			assert.match(log, /Tenant alpha: closed/, "A's old runtime was never closed");
			// B was never touched.
			assert.equal((await B.admin.json("GET", "/api/licenses")).license.plan, "pro");
		});

		test("moving A to its own server: config export plus A's directory boot a single-tenant install with A's data and settings", { skip: dockerImage ? "container mode: the CLI inside the container cannot write to a host path (covered by e2e B17)" : false }, async () => {
			const mark = world.server.log().length;
			world.cli(["suspend", A.id]);
			assert.ok(await eventually(() => /Tenant alpha: closed/.test(world.server.since(mark)), { ms: 30_000 }), "A's runtime never closed");
			const file = join(world.base, "alpha.env");
			const exported = world.cli(["config", "export", A.id, "--out", file]);
			assert.match(exported, /Wrote \d+ setting/);
			assert.ok(!exported.includes(A.webhookSecret ?? "webhook-secret-alpha"), "values are never printed");
			assert.match(readFileSync(file, "utf8"), /^MAILFLARE_LICENSE_PLAN=team$/m);
			const own = join(world.base, "own-alpha");
			cpSync(join(world.dataDir, "tenants", A.id), own, { recursive: true });
			assert.ok(existsSync(join(own, "blobs", "config", "signing-secret")));
			// The same build with tenancy off: this is also the tenancy-off smoke boot.
			const single = await bootServer({ dataDir: own, tenancy: false, nodeArgs: [`--env-file=${file}`] });
			try {
				assert.doesNotMatch(single.log(), /Tenancy on/);
				const admin = await login(single.ports.http, A.host, `admin@${A.domain}`, PASSWORD);
				assert.equal((await admin.json("GET", "/api/licenses")).license.plan, "team");
				const res = await admin.get(`/api/messages?mailboxId=${A.adminMailbox.id}&folder=inbox`);
				const subjects = (res.json()?.messages ?? []).map((message) => message.subject);
				assert.ok(subjects.includes("Collide subject 1"), JSON.stringify(subjects));
				const other = await http(single.ports.http, { method: "POST", host: A.host, path: "/api/auth/login", body: { email: `admin@${B.domain}`, password: PASSWORD } });
				assert.notEqual(other.status, 200, "B's admin does not exist there");
			} finally {
				await single.stop();
			}
		});
	});

	// Last: everything above ran; anything that touched tenant data outside a tenant shows in the server log.
	test("no tenant code ran outside a tenant context (server log)", () => {
		assert.deepEqual(contextErrors(world), []);
	});
});
