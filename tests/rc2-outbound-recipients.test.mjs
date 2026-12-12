import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules } from "./rc2-outbound-fixture.mjs";

// Fork rc2, M5 (docs/relatorios/seguranca-fork-mailflare.md): a "to"/"cc"/"bcc" entry holding a list of addresses
// counted as one recipient, so the 50-recipient cap and the hourly ceiling saw 1 while the provider expanded it.

const m = await loadModules("recipients", {
	send: "src/lib/email/send.ts",
	validators: "src/lib/validators.ts",
});
blockNetwork();

const entryOf = (n, tag = "a") => Array.from({ length: n }, (_, i) => `${tag}${i}@example.org`).join(", ");

test("an array entry that holds a list of addresses is refused by the send schema", () => {
	const base = { from: "kevin@example.com", subject: "s", text: "t", mailboxId: "mb1" };
	for (const to of [["a@example.org, b@example.org"], ["a@example.org b@example.org"], ["a@example.org; b@example.org"], [entryOf(20)]]) {
		const parsed = m.validators.sendEmailSchema.safeParse({ ...base, to });
		assert.equal(parsed.success, false, JSON.stringify(to));
	}
	assert.equal(m.validators.sendEmailSchema.safeParse({ ...base, to: ["a@example.org", "Anna Lee <b@example.org>", '"Lee, Anna" <c@example.org>'] }).success, true);
	// The composer's single header string is split first, as before.
	assert.equal(m.validators.sendEmailSchema.safeParse({ ...base, to: "a@example.org, b@example.org" }).success, true);
});

test("a list inside one entry is counted as its addresses, never as one recipient", async (t) => {
	const f = await createFixture(t, m);
	await m.send.sendEmail(f.env, f.input({ to: ["a@example.org, b@example.org, c@example.org"] }));
	assert.equal(f.raw.prepare("SELECT recipients FROM outbound_sends").get().recipients, 3);
	assert.equal(f.sent.length, 1);
	assert.deepEqual(f.sent[0].to, ["a@example.org", "b@example.org", "c@example.org"]);
});

test("50 entries of 10 addresses do not get past the 50-recipient cap", async (t) => {
	const f = await createFixture(t, m);
	const to = Array.from({ length: 50 }, (_, i) => entryOf(10, `g${i}x`));
	await assert.rejects(m.send.sendEmail(f.env, f.input({ to })), /at most 50 recipients/);
	assert.equal(f.sent.length, 0);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_sends").get().n, 0);
});
