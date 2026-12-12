import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules } from "./rc2-outbound-fixture.mjs";

// Fork rc2, F2 (M7, second review): the responder refused only a DMARC "fail". Mail with no authentication at all
// (no verdict, no DMARC result) still got a reply, so a forged sender could be used for backscatter. These go through
// processInboundMessage, the point that decides, with real verdict shapes (provider verdicts and Cloudflare headers).

const m = await loadModules("fix-autoreply", { inbound: "src/lib/email/inbound.ts" });
blockNetwork();

async function setup(t) {
	const f = await createFixture(t, m);
	f.raw.prepare("UPDATE mailboxes SET auto_reply_enabled = 1, auto_reply_subject = 'Away', auto_reply_body = 'Back Monday' WHERE id = 'mb1'").run();
	f.raw.prepare("UPDATE domains SET status = 'active', routing_enabled = 1").run();
	const store = new Map();
	f.env.BUCKET = {
		put: async (key, value) => { store.set(key, value); },
		get: async (key) => (store.has(key) ? { arrayBuffer: async () => store.get(key) } : null),
		delete: async (key) => { store.delete(key); },
		head: async (key) => (store.has(key) ? { key } : null),
	};
	let n = 0;
	/** One inbound message from `sender` (From header) with the given envelope sender, verdicts and headers. */
	const receive = async ({ sender = "anna@elsewhere.example", envelope = sender, verdicts, headers = {}, subject = "Hello", text = "Could we talk about the schedule on Monday?" } = {}) => {
		n += 1;
		const raw = `From: ${sender}\r\nTo: kevin@example.com\r\nSubject: ${subject}\r\nMessage-ID: <m${n}@${sender.split("@")[1]}>\r\nDate: Tue, 01 Mar 2022 10:00:00 +0000\r\n\r\n${text}\r\n`;
		const rawR2Key = `raw/m${n}`;
		store.set(rawR2Key, new TextEncoder().encode(raw).buffer);
		const before = f.sent.length;
		await m.inbound.processInboundMessage(f.env, { from: envelope, to: "kevin@example.com", rawR2Key, headers: { From: sender, To: "kevin@example.com", "Message-ID": `<m${n}@x>`, ...headers }, verdicts });
		return f.sent.length - before;
	};
	return { ...f, receive };
}

test("authenticated mail (DMARC pass) gets the automatic reply", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({ verdicts: { dmarc: "pass", spf: "pass", dkim: "pass" } }), 1);
});

test("mail with no authentication result at all gets no reply", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({}), 0, "no verdicts, no headers");
	assert.equal(await f.receive({ sender: "bea@elsewhere.example", headers: { "Authentication-Results": "mx.cloudflare.net; none" } }), 0, "no usable result");
	assert.equal(await f.receive({ sender: "cy@elsewhere.example", headers: { "Authentication-Results": "evil.example; dmarc=pass" } }), 0, "a pass written by an untrusted server");
});

test("without DMARC, SPF pass counts only when aligned with the From domain; DKIM alone does not", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({ sender: "a1@elsewhere.example", verdicts: { spf: "pass" } }), 1, "SPF pass, envelope sender on the From domain");
	assert.equal(await f.receive({ sender: "a2@elsewhere.example", envelope: "bounce@esp.example", verdicts: { spf: "pass" } }), 0, "SPF pass for another domain than the From");
	assert.equal(await f.receive({ sender: "a3@elsewhere.example", verdicts: { dkim: "pass" } }), 0, "DKIM pass, alignment unknown");
	assert.equal(await f.receive({ sender: "a4@elsewhere.example", verdicts: { spf: "fail", dkim: "pass" } }), 0);
});

test("a DMARC fail is refused whatever SPF says; a DMARC verdict decides over SPF", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({ sender: "b1@elsewhere.example", verdicts: { dmarc: "fail", spf: "pass" } }), 0);
});

test("spam gets no reply, even when authenticated", async (t) => {
	const f = await setup(t);
	const spam = await f.receive({
		sender: "promo@elsewhere.example",
		verdicts: { dmarc: "pass", spf: "pass", dkim: "pass", spam: "fail" },
		subject: "WIN A FREE PRIZE NOW!!!",
		text: "Click here to claim your free prize, viagra, casino, lottery winner, wire transfer today",
	});
	assert.equal(spam, 0);
	const filed = f.raw.prepare("SELECT status FROM messages WHERE direction = 'inbound' AND from_addr LIKE 'promo@%'").get();
	assert.equal(filed?.status, "spam", "it was filed as spam (the responder was never asked)");
});
