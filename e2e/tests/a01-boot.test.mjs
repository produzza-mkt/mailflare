// A1. Image builds, container starts, HEALTHCHECK goes healthy, /setup completes, migrations incl. the fork ones (9001-9013, no 9008) applied.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appHealth, appLogs, docker, record, startApp, waitFor, web, compose } from "../lib/stack.mjs";
import { DOMAIN, HOST, runSetup, saveState, seedSingle, singleEnv, sql } from "../lib/world.mjs";

test("A1 boot, healthcheck, setup and fork migrations", { timeout: 600_000 }, async () => {
	assert.equal(docker(["image", "inspect", "mailflare-fork:e2e"], { allowFail: true }).status, 0, "image mailflare-fork:e2e built");
	// Fresh volume every time this scenario runs.
	compose(["rm", "-sf", "app"], { allowFail: true });
	docker(["volume", "rm", "-f", "mfe2e-single"], { allowFail: true });
	const t0 = Date.now();
	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	const httpUpMs = Date.now() - t0;
	await waitFor(() => appHealth() === "healthy", 240_000, "HEALTHCHECK healthy");
	const healthyMs = Date.now() - t0;

	const status = await web({ host: HOST, path: "/api/setup/status" });
	assert.equal(status.status, 200);
	const reg = await runSetup();
	assert.equal(reg.status, 200, `setup: ${reg.text.slice(0, 300)}`);
	const state = await seedSingle();
	saveState(state);

	const migrations = sql("select name from d1_migrations order by id").map((r) => r.name);
	const fork = migrations.filter((n) => /^9\d{3}_/.test(n));
	assert.deepEqual(fork.map((n) => n.slice(0, 4)), ["9001", "9002", "9003", "9004", "9005", "9006", "9007", "9009", "9010", "9011", "9012", "9013"], `fork migrations: ${fork}`);
	const logs = appLogs();
	assert.match(logs, /IMAP listening/);
	assert.match(logs, /SMTP submission listening/);
	const lic = await web({ host: HOST, path: "/api/setup/status" });
	record("A1", "pass", { httpUpMs, healthyMs, migrations: migrations.length, fork, setupStatus: lic.json(), domain: DOMAIN, logHead: logs.split("\n").slice(0, 25).join("\n") });
});
