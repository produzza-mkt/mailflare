import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules, seconds } from "./rc2-outbound-fixture.mjs";

// Fork rc2, F3 (M6, third review): the second check of the hourly ceiling counted the whole window after the insert, so
// concurrent sends refused each other (ceiling 2, four at once: none passed) and told the admins for nothing.

const m = await loadModules("f3-ceiling", { ceiling: "src/lib/email/outbound-ceiling.ts" });
blockNetwork();

/** `env.DB` whose statements first ask `hook(sql, params)`, so a test can act between two of the ceiling's steps. */
function hookedDatabase(database, hook) {
	const wrap = (statement, sql, params) => ({
		bind: (...values) => wrap(statement.bind(...values), sql, values),
		first: async (...args) => { await hook(sql, params); return statement.first(...args); },
		run: async () => { await hook(sql, params); return statement.run(); },
		all: async () => { await hook(sql, params); return statement.all(); },
		raw: async (...args) => { await hook(sql, params); return statement.raw(...args); },
	});
	return {
		prepare: (sql) => wrap(database.prepare(sql), sql, []),
		batch: (statements) => database.batch(statements),
		exec: (sql) => database.exec(sql),
	};
}

test("ceiling 2, empty window, 4 concurrent sends: exactly 2 pass", async (t) => {
	const f = await createFixture(t, m);
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "2", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => m.ceiling.takeSendingSlot(f.env, "u1", `c_${i}`, 1)));
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_sends").get().n, 2);
});

test("concurrent sends over the ceiling do not alert the admins for a hour that was not full", async (t) => {
	const f = await createFixture(t, m);
	Object.assign(f.env, { OUTBOUND_MAX_PER_HOUR: "4", OUTBOUND_TENANT_MAX_PER_HOUR: "0" });
	// Four sends under a ceiling of four: all pass, and nobody was refused, so nobody is alerted.
	const results = await Promise.allSettled(Array.from({ length: 4 }, (_, i) => m.ceiling.takeSendingSlot(f.env, "u1", `n_${i}`, 1)));
	assert.equal(results.filter((r) => r.status === "fulfilled").length, 4);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_alerts").get().n, 0);
});

test("a refusal by the second check (another process stored a slot meanwhile) gives its slot back and sends no alert", async (t) => {
	const f = await createFixture(t, m);
	f.raw.prepare("INSERT INTO outbound_sends (id, user_id, recipients, created_at) VALUES ('seed', 'u1', 1, ?)").run(seconds() - 10);
	const env = {
		...f.env,
		OUTBOUND_MAX_PER_HOUR: "2",
		OUTBOUND_TENANT_MAX_PER_HOUR: "0",
		DB: hookedDatabase(f.database, async (sql, params) => {
			if (/insert into ["`]?outbound_sends/i.test(sql) && params.includes("slot-a")) {
				f.raw.prepare("INSERT INTO outbound_sends (id, user_id, recipients, created_at) VALUES ('foreign', 'u1', 1, ?)").run(seconds() - 5);
			}
		}),
	};
	await assert.rejects(m.ceiling.takeSendingSlot(env, "u1", "slot-a", 1), m.ceiling.OutboundCeilingError);
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_sends WHERE id = 'slot-a'").get().n, 0, "its slot is given back");
	assert.equal(f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_alerts").get().n, 0, "the hour was not full when it asked");
});
