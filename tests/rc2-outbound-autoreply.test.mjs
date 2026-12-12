import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { blockNetwork, createFixture, loadModules, root, seconds } from "./rc2-outbound-fixture.mjs";

// Fork rc2, M7 (docs/relatorios/seguranca-fork-mailflare.md): automatic replies took slots from the mailbox owner's
// own hourly quota and from the instance's, so forged senders could use them up (and cause backscatter).

const m = await loadModules("autoreply", {
	autoReply: "src/lib/email/auto-reply.ts",
	send: "src/lib/email/send.ts",
	ceiling: "src/lib/email/outbound-ceiling.ts",
});
blockNetwork();

async function setup(t, limits = {}) {
	const f = await createFixture(t, m);
	f.raw.prepare("UPDATE mailboxes SET auto_reply_enabled = 1, auto_reply_subject = 'Away', auto_reply_body = 'Back Monday' WHERE id = 'mb1'").run();
	Object.assign(f.env, limits);
	// What the inbound pipeline does: an auto-reply that cannot be sent is logged, never fatal.
	const reply = (from, over = {}) => m.autoReply.sendMailboxAutoReply(f.env, {
		mailboxId: "mb1", userId: "u1", deliveredAddress: "kevin@example.com", fromAddress: from, envelopeFrom: from,
		incomingMessageId: `<in-${from}>`, headers: { "Message-ID": `<in-${from}>` }, ...over,
	}).catch(() => undefined);
	return { ...f, reply };
}

test("200 forged messages do not use up the owner's quota", async (t) => {
	const f = await setup(t, { OUTBOUND_MAX_PER_HOUR: "50", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	for (let i = 0; i < 200; i += 1) await f.reply(`forged${i}@elsewhere.example`);
	assert.ok(f.sent.length > 0 && f.sent.length <= 20, `automatic replies are capped (sent ${f.sent.length})`);
	// The owner still has the whole quota.
	for (let i = 0; i < 50; i += 1) await m.send.sendEmail(f.env, f.input({ subject: `Mine ${i}` }));
	assert.equal(f.sent.length >= 50, true);
});

test("automatic replies cannot use up the instance's quota either", async (t) => {
	const f = await setup(t, { OUTBOUND_TENANT_MAX_PER_HOUR: "300" });
	f.raw.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u2', 'lena@example.com', 'Lena', 'x', ?)").run(seconds());
	const seed = f.raw.prepare("INSERT INTO outbound_sends (id, user_id, recipients, created_at) VALUES (?, 'u2', 1, ?)");
	for (let i = 0; i < 400; i += 1) seed.run(`auto:seed${i}`, seconds());
	// Four hundred automatic replies by others are in the hour already: no further one goes out...
	await f.reply("forged@elsewhere.example");
	assert.equal(f.sent.length, 0);
	// ...and regular mail is untouched by them.
	await m.send.sendEmail(f.env, f.input());
	assert.equal(f.sent.length, 1);
});

test("mail that failed DMARC does not get an automatic reply", async (t) => {
	const f = await setup(t);
	await f.reply("forged@elsewhere.example", { dmarc: "fail" });
	assert.equal(f.sent.length, 0);
	await f.reply("real@elsewhere.example", { dmarc: "pass" });
	assert.equal(f.sent.length, 1);
});

test("the inbound pipeline calls the responder only for mail filed as received, never for spam", () => {
	const source = readFileSync(join(root, "src/lib/email/inbound.ts"), "utf8");
	assert.match(source, /if \(status === "received"\) \{\s*try \{\s*await sendMailboxAutoReply\(/);
	assert.match(source, /const status = destination\.status === "received" && spamAnalysis\?\.verdict === "spam"\s*\? "spam"/);
});
