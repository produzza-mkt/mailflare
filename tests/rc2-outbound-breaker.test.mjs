import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules, seconds } from "./rc2-outbound-fixture.mjs";

// Fork rc2, B10 (docs/relatorios/seguranca-fork-mailflare.md): per-recipient 4xx answers (greylisting) counted for the
// provider's circuit breaker, so three greylisted sends moved all outbound mail to the secondary provider for minutes.

const m = await loadModules("breaker", {
	outcome: "src/lib/email/outbound-outcome.ts",
	failover: "src/lib/email/outbound-failover.ts",
});
blockNetwork();

const rcpt = (responseCode) => Object.assign(new Error(`${responseCode} try again later`), { code: "EENVELOPE", responseCode, command: "RCPT TO" });
const breaker = (f) => f.raw.prepare("SELECT * FROM outbound_breaker WHERE provider = 'smtp'").get();

test("a 4xx for one recipient (greylisting) is the message's problem, still retried", () => {
	for (const code of [450, 451, 452]) {
		const outcome = m.outcome.classifyProviderError(rcpt(code));
		assert.equal(outcome.kind, "temporary");
		assert.equal(outcome.scope, "message", String(code));
	}
	// The relay itself being unavailable, or failing before the recipient, still counts against the provider.
	assert.equal(m.outcome.classifyProviderError(rcpt(421)).scope, "outage");
	assert.equal(m.outcome.classifyProviderError(Object.assign(new Error("450 busy"), { code: "EENVELOPE", responseCode: 450, command: "MAIL FROM" })).scope, "outage");
});

test("greylisted recipients never open the breaker", async (t) => {
	const f = await createFixture(t, m);
	const greylisted = m.outcome.classifyProviderError(rcpt(450));
	for (let i = 0; i < 5; i += 1) await m.failover.noteBreakerFailure(f.env, "smtp", greylisted);
	const row = breaker(f);
	assert.ok(!row || (row.failures === 0 && !row.open_until), "nothing counted, nothing opened");
});

test("failures far apart in time do not add up to an open breaker", async (t) => {
	const f = await createFixture(t, m);
	const outage = { kind: "temporary", reason: "down", scope: "outage" };
	const now = Date.now();
	// Two failures an hour ago, a third now: the first two have aged out of the counting window.
	await m.failover.noteBreakerFailure(f.env, "smtp", outage, now - 3600_000);
	await m.failover.noteBreakerFailure(f.env, "smtp", outage, now - 3500_000);
	assert.equal(breaker(f).failures, 2);
	await m.failover.noteBreakerFailure(f.env, "smtp", outage, now);
	const row = breaker(f);
	assert.equal(row.failures, 1);
	assert.equal(row.open_until, null);
	// Three close together still open it.
	await m.failover.noteBreakerFailure(f.env, "smtp", outage, now + 1000);
	await m.failover.noteBreakerFailure(f.env, "smtp", outage, now + 2000);
	assert.ok(breaker(f).open_until * 1000 > now);
});
