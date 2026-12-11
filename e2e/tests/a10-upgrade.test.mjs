// A10. Upgrade path: upstream image (ghcr.io/hieunc229/mailflare:sha-25f2bf3) on a fresh volume, setup + data, then
// the fork image on the same volume (migrations, data, plan from env). Then the documented one-way property: the
// upstream image on the migrated volume must refuse, without damaging data.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appContainerId, appLogs, compose, cx, docker, record, sleep, startApp, waitFor, rawHttp } from "../lib/stack.mjs";
import { DOMAIN, adminSession, eventually, runSetup, singleEnv, sql, loadState, saveState } from "../lib/world.mjs";

const UPSTREAM = "ghcr.io/hieunc229/mailflare:sha-25f2bf3";
const FORK = "mailflare-fork:e2e";

function counts() {
	const t = {};
	for (const name of ["users", "messages", "calendar_events", "domains"]) t[name] = sql(`select count(*) n from ${name}`)[0].n;
	t.migrations = sql("select count(*) n from d1_migrations")[0].n;
	t.fork = sql("select name from d1_migrations where name like '9%'").map((r) => r.name.slice(0, 4));
	return t;
}

test("A10 upgrade upstream -> fork, and the one-way property", { timeout: 1_200_000 }, async () => {
	const keepState = loadState();
	docker(["volume", "rm", "-f", "mfe2e-upgrade"], { allowFail: true });
	await startApp({ env: singleEnv(), volume: "mfe2e-upgrade", image: UPSTREAM, wait: "http" });
	assert.equal((await runSetup()).status, 200, "upstream setup");
	// Upstream without a license refuses account management (403 "A Pro or Team license is required"): seed with the
	// admin's own mailbox only.
	const upAdmin = await adminSession();
	const seedAccount = await upAdmin.req("POST", "/api/accounts", { body: { username: "alice", domainId: (await upAdmin.json("GET", "/api/domains")).domains[0].id, password: "x".repeat(16), role: "user" } });
	cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", `admin@${DOMAIN}`, "--from", "x@sender.example", "--header", "Subject: before upgrade", "--body", "kept?"], { allowFail: true });
	const admin = await adminSession();
	await admin.json("POST", "/api/calendar/events", { title: "upstream event", startsAt: "2027-01-07T10:00:00.000Z", endsAt: "2027-01-07T11:00:00.000Z" });
	await eventually(() => sql("select count(*) n from messages where subject = 'before upgrade'")[0].n === 1, 30_000);
	const licUp = (await admin.json("GET", "/api/licenses")).license;
	const before = counts();

	// Fork image on the same volume.
	await startApp({ volume: "mfe2e-upgrade", image: FORK, wait: "http" });
	const after = counts();
	const admin2 = await adminSession();
	const licFork = (await admin2.json("GET", "/api/licenses")).license;
	const adminWeb = (await admin2.req("GET", "/api/auth/me")).status;
	const ok = after.fork.join() === "9001,9002,9003,9004" && after.users === before.users && after.messages === before.messages && after.calendar_events === before.calendar_events;
	record("A10", ok ? "pass" : "fail", { part: "upstream -> fork", before, after, licenseUpstream: { plan: licUp?.plan, status: licUp?.status }, licenseFork: { plan: licFork?.plan, status: licFork?.status, seats: licFork?.seats ?? licFork?.maxSeats }, adminWebAfterUpgrade: adminWeb, upstreamAccountCreate: seedAccount.status });
	assert.ok(ok, JSON.stringify({ before, after }));

	// One-way: upstream image on the migrated volume.
	compose(["rm", "-sf", "app"]);
	await startApp({ volume: "mfe2e-upgrade", image: UPSTREAM, wait: "none" });
	await sleep(25_000);
	const id = appContainerId();
	const state = docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}} {{.RestartCount}} {{.Config.Image}} {{.Image}}", id], { allowFail: true }).stdout.trim();
	const logs = appLogs().split("\n").filter((l) => /migrat|not part|refus|error/i.test(l)).slice(-8);
	const http = await rawHttp({ path: "/api/setup/status" }).then((r) => r.status).catch((e) => String(e.message).slice(0, 80));
	// Back to the fork: data must be intact.
	compose(["rm", "-sf", "app"]);
	await startApp({ volume: "mfe2e-upgrade", image: FORK, wait: "http" });
	const final = counts();
	const intact = final.users === after.users && final.messages === after.messages && final.migrations === after.migrations;
	record("A10", "observed", { part: "upstream on migrated volume", containerState: state, httpStatus: http, logs, finalCounts: final, dataIntact: intact });
	await startApp({ env: singleEnv(), volume: "mfe2e-single", image: FORK, wait: "http" });
	saveState(keepState);
	assert.ok(intact, "data intact after the downgrade attempt");
	// docs/fork-migrations.md says the upstream image refuses a database with 9xxx ledger rows. Observed: it starts and serves.
	const { xfail } = await import("../lib/xfail.mjs");
	await xfail("D-ONEWAY: upstream image starts and serves on a fork-migrated volume (docs say it refuses)", "A10", () => assert.ok(!/^running/.test(state) || http !== 200, JSON.stringify({ state, http })));
});
