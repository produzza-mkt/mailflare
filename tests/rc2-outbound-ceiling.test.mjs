import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules, seconds } from "./rc2-outbound-fixture.mjs";

// Fork rc2, M6 (docs/relatorios/seguranca-fork-mailflare.md): the hourly ceiling counted and then inserted, so
// parallel sends all passed; a scheduled send took its slot when scheduled, so it was never checked again when due.

const m = await loadModules("ceiling", {
	send: "src/lib/email/send.ts",
	ceiling: "src/lib/email/outbound-ceiling.ts",
});
blockNetwork();

test("N parallel sends above the ceiling: never more than the ceiling passes", async (t) => {
	const f = await createFixture(t, m);
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "5", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	const results = await Promise.allSettled(Array.from({ length: 20 }, (_, i) => m.ceiling.takeSendingSlot(f.env, "u1", `job_${i}`, 1)));
	// F2: the second check counts every slot of the window, so sends racing each other may refuse each other (the safe side).
	assert.ok(results.filter((r) => r.status === "fulfilled").length <= 5);
	for (const r of results.filter((r) => r.status === "rejected")) assert.ok(r.reason instanceof m.ceiling.OutboundCeilingError);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_sends").get().n, results.filter((r) => r.status === "fulfilled").length, "a refused send leaves no slot behind");
	// Sent one after the other, exactly the ceiling passes.
	const serial = await createFixture(t, m);
	Object.assign(serial.env, { OUTBOUND_MAX_PER_HOUR: "5", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	let passed = 0;
	for (let i = 0; i < 20; i += 1) await m.ceiling.takeSendingSlot(serial.env, "u1", `seq_${i}`, 1).then(() => { passed += 1; }, () => {});
	assert.equal(passed, 5);
});

test("parallel sends above the recipient ceiling and the tenant ceiling are held too", async (t) => {
	const f = await createFixture(t, m);
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "0", OUTBOUND_MAX_RECIPIENTS_PER_HOUR: "10" });
	const byRecipients = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => m.ceiling.takeSendingSlot(f.env, "u1", `r_${i}`, 3)));
	assert.ok(byRecipients.filter((r) => r.status === "fulfilled").length <= 3);

	const g = await createFixture(t, m);
	Object.assign(g.env, { OUTBOUND_MAX_PER_HOUR: "0", OUTBOUND_MAX_RECIPIENTS_PER_HOUR: "0", OUTBOUND_TENANT_MAX_PER_HOUR: "4" });
	const byTenant = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => m.ceiling.takeSendingSlot(g.env, "u1", `t_${i}`, 1)));
	assert.ok(byTenant.filter((r) => r.status === "fulfilled").length <= 4);
});

test("scheduled sends due at the same instant respect the ceiling", async (t) => {
	const f = await createFixture(t, m);
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "2", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	// Each one is scheduled an hour apart from the previous scheduling, so the slot taken then has left the window.
	const messageIds = [];
	for (let i = 0; i < 4; i += 1) {
		const result = await m.send.sendEmail(f.env, f.input({ subject: `Scheduled ${i}`, scheduledAt: new Date(Date.now() + 5 * 3600_000).toISOString() }));
		assert.ok(result.scheduled);
		messageIds.push(result.messageId);
		f.raw.prepare("UPDATE outbound_sends SET created_at = created_at - 3601").run();
	}
	// They all fall due now.
	f.raw.prepare("UPDATE outbound_jobs SET scheduled_at = ?").run(seconds() - 1);
	const jobs = f.raw.prepare("SELECT id, message_id FROM outbound_jobs").all();
	await Promise.all(jobs.map((job) => m.send.processOutboundQueue(f.env, { kind: "email.scheduled", jobId: job.id, messageId: job.message_id, scheduledAt: new Date(Date.now() - 1000).toISOString() })));
	assert.ok(f.sent.length <= 2, "never more than the ceiling goes out");
	const states = f.raw.prepare("SELECT status FROM messages WHERE direction = 'outbound'").all().map((r) => r.status);
	assert.equal(states.filter((s) => s === "sent").length, f.sent.length);
	assert.equal(states.filter((s) => s === "sent" || s === "failed").length, 4, "the rest failed, none is left hanging");
});
