// Cross-tenant leak tests for the mail protocols (IMAP, SMTP submission, inbound SMTP) and outbound mail, black-box
// against the built server (dist/server.mjs, tenancy on). Each tenant's outbound SMTP_URL points at its own sink in
// this process, so what a tenant sends (password resets, user mail) can be read and replayed against the other.
// This world runs WITHOUT TRUST_PROXY (the HTTP suite runs with it), so the Host checks here cover that mode.
//
// Run: node --test tests/tenant-leak-mail.test.mjs   (skips when dist/server.mjs is not built)
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { after, before, describe, test } from "node:test";
import { bootWorld, contextErrors, eventually, http, imapConnect, rawMessage, root, skipReason, sleep, smtpDeliver, submissionConnect } from "./helpers/tenant-leak-world.mjs";

const require = createRequire(`${root}/package.json`);

let world;
let A;
let B;
const sinks = {};
// Both tenants get the same INBOUND_WEBHOOK_SECRET on purpose: an operator copying one value into every tenant must
// not give them a shared signing key (forwarding-loop marker, undo tokens, OIDC state, calendar confirmations).
const SHARED_OPERATOR_SECRET = "shared-operator-secret-0123456789abcdef";

async function freePort() {
	return new Promise((resolve) => {
		const server = createServer();
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

/** An SMTP sink that keeps every message it is given: `{ port, messages: [{ from, to, raw }], close() }`. */
async function startSink() {
	const { SMTPServer } = require("smtp-server");
	const messages = [];
	const server = new SMTPServer({
		authOptional: true,
		disabledCommands: ["STARTTLS", "AUTH"],
		logger: false,
		onData(stream, session, callback) {
			const chunks = [];
			stream.on("data", (chunk) => chunks.push(chunk));
			stream.on("end", () => {
				messages.push({ from: session.envelope.mailFrom?.address, to: session.envelope.rcptTo.map((r) => r.address), raw: Buffer.concat(chunks).toString("utf8") });
				callback();
			});
		},
	});
	const port = await freePort();
	await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
	return { port, messages, close: () => new Promise((resolve) => server.close(resolve)) };
}

const inbox = async (t, client = t.admin, mailbox = t.adminMailbox) => (await client.json("GET", `/api/messages?mailboxId=${mailbox.id}&folder=inbox`)).messages;

async function imapLogin(user, secret) {
	const client = await imapConnect(world.server.ports.imap);
	await client.greeting();
	const result = await client.login(user, secret);
	return { client, result };
}

describe("tenant leak: mail protocols", { skip: skipReason, timeout: 600_000 }, () => {
	before(async () => {
		sinks.a = await startSink();
		sinks.b = await startSink();
		world = await bootWorld({
			configure: (cli) => {
				cli(["config", "set", "alpha", `SMTP_URL=smtp://127.0.0.1:${sinks.a.port}`, "APP_URL=http://a.test", `INBOUND_WEBHOOK_SECRET=${SHARED_OPERATOR_SECRET}`]);
				cli(["config", "set", "beta", `SMTP_URL=smtp://127.0.0.1:${sinks.b.port}`, "APP_URL=http://b.test", `INBOUND_WEBHOOK_SECRET=${SHARED_OPERATOR_SECRET}`]);
			},
		});
		A = world.a;
		B = world.b;
		// With SMTP_URL, the "cloudflare" sending choice sends over SMTP: each tenant's domain sends through its sink.
		for (const t of [A, B]) await t.admin.json("PUT", `/api/domains/${t.domainId}/sending`, { provider: "cloudflare" });
	}, { timeout: 300_000 });
	after(async () => {
		await world?.stop();
		await sinks.a?.close();
		await sinks.b?.close();
	});

	describe("IMAP", () => {
		test("A's app password works only as A's own address; every crossing fails exactly like a wrong password", async () => {
			const own = await imapLogin(`admin@${A.domain}`, A.appPassword);
			assert.equal(own.result.status, "OK");
			own.client.end();
			const reference = await imapLogin("admin@nowhere.test", "wrong");
			reference.client.end();
			const cases = [
				[`admin@${B.domain}`, A.appPassword],
				[`admin@${A.domain}`, B.appPassword],
				[`user@${B.domain}`, A.userAppPassword],
				["admin", A.appPassword],
				[`admin@${A.domain}.`, A.appPassword],
				[`admin@${B.domain}@${A.domain}`, B.appPassword],
				[`admin@${A.domain}@${B.domain}`, A.appPassword],
				[`admin%${A.domain}`, A.appPassword],
				[`admin@${A.domain}`, "Collide-Pass-123"],
			];
			for (const [user, secret] of cases) {
				const { client, result } = await imapLogin(user, secret);
				client.end();
				assert.equal(result.status, "NO", `${user} logged in`);
				assert.equal(result.detail, reference.result.detail, user);
			}
		});

		test("after login in A nothing of B is listed, fetched, searched or written, although UIDs 1..3 exist in both", async () => {
			const { client } = await imapLogin(`admin@${A.domain}`, A.appPassword);
			try {
				const list = await client.cmd('LIST "" "*"');
				assert.ok(!/beta|b\.test/i.test(list.text), list.text);
				const select = await client.cmd("SELECT INBOX");
				assert.equal(select.status, "OK");
				const fetched = await client.cmd("UID FETCH 1:* (BODY.PEEK[TEXT])");
				assert.match(fetched.text, /SECRET-ALPHA/);
				assert.doesNotMatch(fetched.text, /SECRET-BETA/);
				const search = await client.cmd('SEARCH TEXT "SECRET-BETA"');
				assert.match(search.text, /\* SEARCH\r\n/);
				for (const name of ["b.test", "beta", `admin@${B.domain}/INBOX`, "../beta/INBOX", "#shared/beta", `Other Users/admin@${B.domain}`]) {
					const status = await client.cmd(`STATUS "${name}" (MESSAGES)`);
					assert.notEqual(status.status, "OK", `STATUS ${name}: ${status.text}`);
					const sel = await client.cmd(`EXAMINE "${name}"`);
					assert.notEqual(sel.status, "OK", `EXAMINE ${name}: ${sel.text}`);
					await client.cmd("SELECT INBOX");
				}
				const copy = await client.cmd(`UID COPY 1 "${B.domain}"`);
				assert.notEqual(copy.status, "OK", copy.text);
			} finally {
				client.end();
			}
		});

		const append = async (client, subject, plus) => {
			const body = rawMessage({ from: `admin@${A.domain}`, to: `admin@${B.domain}`, subject });
			if (plus) {
				client.write(`ap1 APPEND INBOX {${Buffer.byteLength(body)}+}\r\n${body}\r\n`);
				return client.finish("ap1");
			}
			client.write(`ap2 APPEND INBOX {${Buffer.byteLength(body)}}\r\n`);
			await client.expect("+ ");
			client.write(`${body}\r\n`);
			return client.finish("ap2");
		};

		test("APPEND in A never lands in B (the same mailbox names exist in both)", async (t) => {
			const before = (await inbox(B)).length;
			for (const plus of [true, false]) {
				const { client } = await imapLogin(`admin@${A.domain}`, A.appPassword);
				try {
					await client.cmd("SELECT INBOX");
					const result = await append(client, `APPEND from A ${plus ? "literal+" : "sync literal"}`, plus);
					t.diagnostic(`APPEND (${plus ? "LITERAL+" : "synchronizing literal"}) after SELECT: ${result.status} ${result.detail}`);
				} finally {
					client.end();
				}
			}
			await sleep(1000);
			assert.equal((await inbox(B)).length, before, "A's APPEND changed B's inbox");
		});

		test("FUNCTIONAL, not a leak: IMAP writes after SELECT work with tenancy on (APPEND fails closed with TenantContextError at HEAD)", async (t) => {
			const { client } = await imapLogin(`admin@${A.domain}`, A.appPassword);
			const outcome = {};
			try {
				await client.cmd("SELECT INBOX");
				outcome.appendPlus = (await append(client, "APPEND functional literal+", true)).status;
				outcome.appendSync = (await append(client, "APPEND functional sync", false)).status;
				outcome.create = (await client.cmd('CREATE "Probe folder"')).status;
				outcome.store = (await client.cmd("UID STORE 1 +FLAGS (\\Flagged)")).status;
				outcome.copy = (await client.cmd('UID COPY 1 "Probe folder"')).status;
				outcome.move = (await client.cmd('UID MOVE 2 "Probe folder"')).status;
				outcome.storeDeleted = (await client.cmd("UID STORE 3 +FLAGS (\\Deleted)")).status;
				outcome.expunge = (await client.cmd("EXPUNGE")).status;
			} finally {
				client.end();
			}
			await sleep(1000);
			const stored = (await inbox(A)).filter((m) => m.subject?.startsWith("APPEND functional")).length;
			t.diagnostic(`IMAP write outcomes in A: ${JSON.stringify(outcome)}; APPENDed messages found in A's inbox afterwards: ${stored}`);
			assert.deepEqual(Object.entries(outcome).filter(([, status]) => status !== "OK"), []);
		});

		test("IDLE in B hears nothing about A's new mail", async () => {
			const idle = async (t) => {
				const { client } = await imapLogin(`admin@${t.domain}`, t.appPassword);
				await client.cmd("SELECT INBOX");
				client.write("i1 IDLE\r\n");
				await client.expect("+ ");
				client.buffer = "";
				return client;
			};
			const a = await idle(A);
			const b = await idle(B);
			try {
				const raw = rawMessage({ from: "idle@sender.example", to: `admin@${A.domain}`, subject: "IDLE probe for A" });
				assert.equal((await smtpDeliver(world.server.ports.smtp, { from: "idle@sender.example", to: `admin@${A.domain}`, raw })).end?.code, 250);
				await a.waitFor((buffer) => /EXISTS/.test(buffer), 20_000);
				await sleep(1500);
				assert.equal(b.buffer, "", `B's IDLE got: ${JSON.stringify(b.buffer)}`);
			} finally {
				a.end();
				b.end();
			}
		});

	});

	describe("SMTP submission", () => {
		const session = async (user, secret) => {
			const client = await submissionConnect(world.server.ports.submission);
			await client.reply();
			await client.cmd("EHLO client.example");
			return { client, auth: await client.authPlain(user, secret) };
		};

		test("crossed logins fail like a wrong password", async () => {
			const own = await session(`admin@${A.domain}`, A.appPassword);
			assert.equal(own.auth.code, 235);
			own.client.end();
			for (const [user, secret] of [[`admin@${B.domain}`, A.appPassword], [`admin@${A.domain}`, B.appPassword], ["admin", A.appPassword], [`ADMIN@${B.domain.toUpperCase()}`, A.appPassword]]) {
				const { client, auth } = await session(user, secret);
				client.end();
				assert.equal(auth.code, 535, `${user}: ${auth.text}`);
			}
		});

		test("authenticated in A: B's domain is refused as envelope sender and as From", async () => {
			const { client } = await session(`admin@${A.domain}`, A.appPassword);
			try {
				assert.equal((await client.cmd(`MAIL FROM:<admin@${B.domain}>`)).code, 550);
				await client.cmd("RSET");
				assert.equal((await client.cmd(`MAIL FROM:<admin@${A.domain}>`)).code, 250);
				assert.equal((await client.cmd(`RCPT TO:<user@${B.domain}>`)).code, 250);
				assert.equal((await client.cmd("DATA")).code, 354);
				const end = await client.data(rawMessage({ from: `admin@${B.domain}`, to: `user@${B.domain}`, subject: "Spoofed B From" }));
				assert.ok(end.code >= 500, `From: of B accepted: ${end.text}`);
			} finally {
				client.end();
			}
		});

		test("mail from A to B leaves through A's own outbound (A's sink), never straight into B", async () => {
			const subject = `A to B via submission ${Date.now()}`;
			const beforeB = await inbox(B, B.user, B.userMailbox);
			const { client } = await session(`admin@${A.domain}`, A.appPassword);
			try {
				assert.equal((await client.cmd(`MAIL FROM:<admin@${A.domain}>`)).code, 250);
				assert.equal((await client.cmd(`RCPT TO:<user@${B.domain}>`)).code, 250);
				await client.cmd("DATA");
				const end = await client.data(rawMessage({ from: `admin@${A.domain}`, to: `user@${B.domain}`, subject }));
				assert.equal(end.code, 250, end.text);
			} finally {
				client.end();
			}
			const sent = await eventually(() => sinks.a.messages.find((m) => m.raw.includes(subject)), { ms: 30_000 });
			assert.ok(sent, `A's sink never got it; server log: ${world.server.log().slice(-1500)}`);
			assert.deepEqual(sent.to, [`user@${B.domain}`]);
			assert.ok(!sinks.b.messages.some((m) => m.raw.includes(subject)), "B's outbound sent A's mail");
			await sleep(1000);
			const afterB = await inbox(B, B.user, B.userMailbox);
			assert.ok(!afterB.some((m) => m.subject === subject), "A's mail was short-circuited into B's inbox");
			assert.equal(afterB.length, beforeB.length);
		});
	});

	describe("inbound SMTP", () => {
		test("one transaction to both tenants: the other tenant's recipients are deferred (452 4.5.3) and retried apart; each stores exactly one copy, no envelope of the other", async () => {
			// DATA has one reply for the whole transaction. With recipients of two tenants in it, B's refusal (550) or
			// failure (451) would be reported for A's already stored copy too, and the sender's retry would duplicate it.
			// So one transaction carries recipients of one tenant only, the way an MTA defers "too many recipients".
			const subject = `Both tenants ${Date.now()}`;
			const raw = rawMessage({ from: "multi@sender.example", to: "undisclosed-recipients:;", subject, body: "multi" });
			const first = await smtpDeliver(world.server.ports.smtp, { from: "multi@sender.example", to: [`admin@${A.domain}`, `admin@${B.domain}`, `user@${B.domain}`], raw });
			assert.deepEqual(first.rcpt.map((r) => r.code), [250, 452, 452]);
			assert.match(first.rcpt[1].text, /4\.5\.3/);
			assert.equal(first.end.code, 250);
			// The sending MTA's retry: the deferred recipients, in a transaction of their own.
			const retry = await smtpDeliver(world.server.ports.smtp, { from: "multi@sender.example", to: [`admin@${B.domain}`, `user@${B.domain}`], raw });
			assert.deepEqual(retry.rcpt.map((r) => r.code), [250, 250]);
			assert.equal(retry.end.code, 250);
			for (const [t, other] of [[A, B], [B, A]]) {
				const message = await eventually(async () => (await inbox(t)).find((m) => m.subject === subject), { ms: 30_000 });
				assert.ok(message, `${t.id} did not get it`);
				await sleep(1500);
				assert.equal((await inbox(t)).filter((m) => m.subject === subject).length, 1, `${t.id} stored it more than once`);
				const detail = await t.admin.json("GET", `/api/messages/${message.id}`);
				const original = await t.admin.get(`/api/messages/${message.id}/original`);
				const text = `${JSON.stringify(detail)}\n${original.text}`;
				assert.ok(!text.includes(other.domain), `${t.id}'s copy names ${other.domain}: ${text.slice(0, 600)}`);
			}
		});

		test("a reject rule of B never turns a transaction that A already stored into a 550", async () => {
			// B refuses mail from this sender at RCPT; A's recipient in the same transaction is accepted and stored once.
			const sender = `blocked-${Date.now()}@sender.example`;
			const rule = await B.admin.req("POST", "/api/routing-rules/domain", { body: { domainId: B.domainId, matchField: "sender", matchOperator: "exact", matchValue: sender, action: "reject", rejectReason: "Blocked by B" } });
			assert.ok(rule.status < 300, `B's reject rule: ${rule.status} ${rule.text.slice(0, 200)}`);
			const subject = `B rejects ${Date.now()}`;
			const replies = await smtpDeliver(world.server.ports.smtp, { from: sender, to: [`admin@${A.domain}`, `admin@${B.domain}`], raw: rawMessage({ from: sender, to: `admin@${A.domain}`, subject }) });
			assert.equal(replies.rcpt[0].code, 250);
			assert.ok(replies.rcpt[1].code >= 400, `B's recipient: ${replies.rcpt[1].text}`);
			assert.equal(replies.end.code, 250, `A's stored copy reported as failed: ${replies.end?.text}`);
			assert.ok(await eventually(async () => (await inbox(A)).some((m) => m.subject === subject), { ms: 30_000 }));
		});

		test("recipient domains route by owner regardless of case; unknown domains are refused like a foreign domain", async () => {
			const subject = `Case routing ${Date.now()}`;
			const replies = await smtpDeliver(world.server.ports.smtp, { from: "case@sender.example", to: [`ADMIN@${B.domain.toUpperCase()}`, "admin@nowhere.test"], raw: rawMessage({ from: "case@sender.example", to: `admin@${B.domain}`, subject }) });
			assert.equal(replies.rcpt[0].code, 250);
			assert.equal(replies.rcpt[1].code, 550);
			assert.ok(await eventually(async () => (await inbox(B)).some((m) => m.subject === subject), { ms: 30_000 }));
			assert.ok(!(await inbox(A)).some((m) => m.subject === subject));
		});
	});

	describe("outbound tokens", () => {
		test("tenants given the same operator secret still sign with different keys (forwarding-loop marker)", async () => {
			// The marker is an HMAC over Message-ID and From, keyed with the install's signing secret: with a shared key,
			// B would accept A's marker as its own and stop forwarding mail that A forwarded (or the reverse).
			for (const t of [A, B]) {
				const res = await t.user.req("PATCH", "/api/settings/forwarding", { body: { forwardingEmail: `fwd-${t.id}@external.example`, password: "Collide-User-456" } });
				assert.equal(res.status, 200, `${t.id} forwarding: ${res.status} ${res.text}`);
			}
			const messageId = `<marker-${Date.now()}@sender.example>`;
			const markers = {};
			for (const t of [A, B]) {
				const before = (t === A ? sinks.a : sinks.b).messages.length;
				const raw = rawMessage({ from: "marker@sender.example", to: `user@${t.domain}`, subject: "Marker probe" }).replace(/^Message-ID: .*$/m, `Message-ID: ${messageId}`);
				assert.equal((await smtpDeliver(world.server.ports.smtp, { from: "marker@sender.example", to: `user@${t.domain}`, raw })).end?.code, 250);
				const forwarded = await eventually(() => (t === A ? sinks.a : sinks.b).messages.slice(before).find((m) => m.raw.includes(messageId)), { ms: 30_000 });
				assert.ok(forwarded, `${t.id} did not forward; log: ${world.server.log().slice(-1500)}`);
				markers[t.id] = forwarded.raw.match(/^X-Mailflare-Forwarded: *(\S+)/im)?.[1];
				assert.ok(markers[t.id], `${t.id}'s forward carries no marker`);
			}
			assert.notEqual(markers[A.id], markers[B.id], "A and B produced the same signed marker: they share a signing key");
		});

		test("a password-reset token minted on A is refused on B (and still valid on A)", async () => {
			const before = sinks.a.messages.length;
			const res = await http(world.port, { method: "POST", host: A.host, path: "/api/auth/password-reset/request", body: { email: `admin@${A.domain}` } });
			assert.equal(res.status, 200);
			const mail = await eventually(() => sinks.a.messages.slice(before).find((m) => /reset-password\?token=/.test(m.raw)), { ms: 30_000 });
			assert.ok(mail, `no reset mail in A's sink; log: ${world.server.log().slice(-1500)}`);
			assert.ok(!sinks.b.messages.some((m) => m.raw === mail.raw), "B's outbound sent A's reset");
			const token = decodeURIComponent(mail.raw.replace(/=\r?\n/g, "").replace(/=3D/g, "=").match(/reset-password\?token=([^"\s<&]+)/)[1]);
			assert.match(mail.raw, /http:\/\/a\.test\/reset-password/, "the link uses A's own APP_URL");
			const crossed = await http(world.port, { method: "POST", host: B.host, path: "/api/auth/password-reset/confirm", body: { token, password: "Taken-Over-789" } });
			assert.ok(crossed.status >= 400, `B accepted A's reset token: ${crossed.status} ${crossed.text}`);
			const takeover = await http(world.port, { method: "POST", host: B.host, path: "/api/auth/login", body: { email: `admin@${B.domain}`, password: "Taken-Over-789" } });
			assert.equal(takeover.status, 401);
			const own = await http(world.port, { method: "POST", host: A.host, path: "/api/auth/password-reset/confirm", body: { token, password: "Collide-Pass-123" } });
			assert.ok(own.status < 300, `the token is valid on A: ${own.status} ${own.text}`);
		});
	});

	// Last: it exhausts A's app-password guess limiter (shared by IMAP and submission within A).
	describe("shared limits", () => {
		test("failed IMAP logins as A's admin do not throttle B's admin from the same address", async () => {
			for (let i = 0; i < 30; i++) {
				const { client } = await imapLogin(`admin@${A.domain}`, `wrongwrongwrong${i}`);
				client.end();
			}
			const { client, result } = await imapLogin(`admin@${B.domain}`, B.appPassword);
			client.end();
			assert.equal(result.status, "OK", `B throttled by A's failures: ${result.detail}`);
		});
	});

	describe("host handling without TRUST_PROXY", () => {
		test("forwarding headers cannot move a request to another tenant", async () => {
			for (const headers of [{ "X-Forwarded-Host": A.host }, { Forwarded: `host=${A.host}` }, { "X-Original-Host": A.host }, { "X-Host": A.host }]) {
				const res = await http(world.port, { host: B.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}`, ...headers } });
				assert.equal(res.status, 401, JSON.stringify(headers));
			}
		});
	});

	// Last: everything above ran; anything that touched tenant data outside a tenant shows in the server log.
	test("no tenant code ran outside a tenant context (server log)", () => {
		assert.deepEqual(contextErrors(world), []);
	});
});
