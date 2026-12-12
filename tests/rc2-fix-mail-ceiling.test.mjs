import assert from "node:assert/strict";
import test from "node:test";
import { blockNetwork, createFixture, loadModules, seconds } from "./rc2-outbound-fixture.mjs";

// Fork rc2, F2 (M6, second review): the second check of the hourly ceiling counted only the slots ahead of the sender
// in (created_at, id) order. A sender that stored its slot late, with an earlier position, was let through next to
// one that had already passed: three sends under a ceiling of two.

const m = await loadModules("fix-ceiling", { ceiling: "src/lib/email/outbound-ceiling.ts" });
blockNetwork();

const deferred = () => {
	let resolve;
	const promise = new Promise((r) => { resolve = r; });
	return { promise, resolve };
};

/** `env.DB` whose statements first ask `hook(sql, params)`, so a test decides who runs when. */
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

test("a send that stores its slot late, ahead of one that already passed, does not make the hour exceed the ceiling", async (t) => {
	const f = await createFixture(t, m);
	f.raw.prepare("INSERT INTO outbound_sends (id, user_id, recipients, created_at) VALUES ('seed', 'u1', 1, ?)").run(seconds() - 10);
	const reachedInsert = deferred();
	const release = deferred();
	const env = {
		...f.env,
		OUTBOUND_MAX_PER_HOUR: "2",
		OUTBOUND_TENANT_MAX_PER_HOUR: "0",
		DB: hookedDatabase(f.database, async (sql, params) => {
			if (/insert into ["`]?outbound_sends/i.test(sql) && params.includes("slot-a")) {
				reachedInsert.resolve();
				await release.promise;
			}
		}),
	};
	const now = Date.now();
	// A passed its first check and waits to store its slot, with an earlier time than B's.
	const a = m.ceiling.takeSendingSlot(env, "u1", "slot-a", 1, now - 5000).then(() => "ok", () => "refused");
	await reachedInsert.promise;
	// B asks while A waits: under the lock B queues behind A (it does not run in between).
	const b = m.ceiling.takeSendingSlot(env, "u1", "slot-b", 1, now).then(() => "ok", () => "refused");
	await new Promise((resolve) => setImmediate(resolve));
	release.resolve();
	const results = [await a, await b];
	const stored = f.raw.prepare("SELECT COUNT(*) AS n FROM outbound_sends").get().n;
	assert.deepEqual(results, ["ok", "refused"], "A, which asked first, passes; B finds the hour full");
	assert.equal(stored, 2, `exactly the ceiling of 2 is stored (seed and A), got ${stored}`);
});
