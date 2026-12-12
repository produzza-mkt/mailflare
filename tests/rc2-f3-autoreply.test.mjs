import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules } from "./rc2-outbound-fixture.mjs";

// Fork rc2, F3: SPF alignment for the automatic reply compared by suffix; it now compares the organisational domain
// (Public Suffix List), so sibling subdomains align and a public-suffix envelope sender never does.

const m = await loadModules("f3-autoreply", { inbound: "src/lib/email/inbound.ts" });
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

test("SPF pass aligns by organisational domain: news.* with bounce.* of the same organisation", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({ sender: "a@news.elsewhere.com", envelope: "bounce@bounce.elsewhere.com", verdicts: { spf: "pass" } }), 1);
	assert.equal(await f.receive({ sender: "b@news.elsewhere.com", envelope: "bounce@other.com", verdicts: { spf: "pass" } }), 0, "another organisation");
});

test("SPF pass never aligns through a public suffix", async (t) => {
	const f = await setup(t);
	assert.equal(await f.receive({ sender: "c@shop.example.co.uk", envelope: "bounce@co.uk", verdicts: { spf: "pass" } }), 0, "the envelope domain is a public suffix");
	assert.equal(await f.receive({ sender: "d@alice.github.io", envelope: "bounce@bob.github.io", verdicts: { spf: "pass" } }), 0, "tenants of a private suffix are not one organisation");
});
