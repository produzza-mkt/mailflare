#!/usr/bin/env node
// One entry point for the e2e harness.
//   node e2e/run.mjs all                 build images, start the stack, run every scenario, tear down
//   node e2e/run.mjs up                  build (if needed) and start the shared services (certs, Authentik, proxy, sink, clients)
//   node e2e/run.mjs test a01 a02 ...    run the selected scenario files (prefix match on e2e/tests/<name>*.test.mjs)
//   node e2e/run.mjs down                remove the stack, its volumes and the app data volumes it created
//   node e2e/run.mjs compose <args...>   docker compose with the project's flags
// Environment: E2E_RUN_DIR (secrets, generated env files, results; default <tmp>/mfe2e-run), E2E_KEEP=1 keeps the stack after `all`.
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { E2E_DIR, PROJECT, RUN_DIR, compose, docker, caPem, secrets, ensureProviderProxy } from "./lib/stack.mjs";
import { configureAuthentik, waitForAuthentik } from "./lib/authentik.mjs";

const [command = "help", ...rest] = process.argv.slice(2);

async function up() {
	secrets();
	const repo = join(E2E_DIR, "..");
	if (process.env.E2E_SKIP_BUILD !== "1") {
		if (docker(["image", "inspect", "mailflare-fork:e2e"], { allowFail: true }).status !== 0 || process.env.E2E_REBUILD === "1") {
			console.log("building mailflare-fork:e2e from the repo Dockerfile ...");
			docker(["build", "-t", "mailflare-fork:e2e", repo], { timeout: 3_600_000 });
		}
		compose(["build", "clients"], { timeout: 1_800_000 });
	}
	compose(["run", "--rm", "certs"]);
	caPem();
	docker(["volume", "create", "--label", "mfe2e=1", "mfe2e-single"]);
	// Server before worker: both mount the fresh akdata volume and both create its /media symlink; started together on
	// a new volume, one of them fails with "failed to create symlink ... file exists" (seen on a cold start).
	compose(["up", "-d", "authentik-db", "authentik-server"]);
	compose(["up", "-d", "authentik-worker", "caddy", "toxiproxy", "dns", "mailpit", "clients"]);
	await waitForAuthentik();
	await configureAuthentik();
	await ensureProviderProxy();
	console.log(`stack up; run dir ${RUN_DIR}`);
}

/** Keeps `docker logs` of every container of the project (app, Authentik, ...) in <RUN_DIR>/logs before they are removed. */
function saveLogs() {
	const dir = join(RUN_DIR, "logs");
	mkdirSync(dir, { recursive: true });
	const rows = docker(["ps", "-a", "--filter", `label=com.docker.compose.project=${PROJECT}`, "--format", "{{.ID}} {{.Names}}"], { allowFail: true }).stdout.trim().split(/\r?\n/).filter(Boolean);
	for (const row of rows) {
		const [id, name] = row.split(" ");
		const r = docker(["logs", id], { allowFail: true });
		writeFileSync(join(dir, `${name}.log`), `${r.stdout}${r.stderr}`);
	}
	console.log(`saved logs of ${rows.length} container(s) to ${dir}`);
}

function down() {
	try { saveLogs(); } catch (e) { console.log(`could not save logs: ${e.message}`); }
	compose(["--profile", "tools", "down", "-v", "--remove-orphans"], { allowFail: true });
	const vols = docker(["volume", "ls", "-q", "--filter", "label=mfe2e=1"]).stdout.trim().split(/\s+/).filter(Boolean);
	for (const v of vols) docker(["volume", "rm", "-f", v], { allowFail: true });
	// Per-stack leftovers: the throwaway CA and the seeded-state file refer to volumes that no longer exist.
	for (const f of ["ca.pem", "single-state.json"]) rmSync(join(RUN_DIR, f), { force: true });
	console.log(`removed stack and ${vols.length} app volume(s)`);
}

function test(selectors) {
	const files = readdirSync(join(E2E_DIR, "tests")).filter((f) => f.endsWith(".test.mjs")).sort();
	const chosen = selectors.length ? files.filter((f) => selectors.some((s) => f.startsWith(s))) : files;
	if (!chosen.length) throw new Error(`no scenario matches ${selectors.join(" ")}`);
	const started = Date.now();
	// E2E_TEST_ARGS: extra node --test options, e.g. --test-skip-pattern=Q10 to run part of a long scenario.
	const extra = (process.env.E2E_TEST_ARGS ?? "").split(" ").filter(Boolean);
	const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=spec", ...extra, ...chosen.map((f) => join(E2E_DIR, "tests", f))], { stdio: "inherit", env: { ...process.env, E2E_RUN_DIR: RUN_DIR } });
	console.log(`scenarios ${chosen.join(", ")} took ${Math.round((Date.now() - started) / 1000)} s`);
	return result.status ?? 1;
}

switch (command) {
	case "up": await up(); break;
	case "down": down(); break;
	case "test": process.exitCode = test(rest); break;
	case "compose": {
		const r = compose(rest, { allowFail: true });
		process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status;
		break;
	}
	case "all": {
		const started = Date.now();
		await up();
		try { process.exitCode = test(rest); } finally { if (process.env.E2E_KEEP !== "1") down(); }
		console.log(`total ${Math.round((Date.now() - started) / 60000)} min`);
		break;
	}
	default:
		console.log("usage: node e2e/run.mjs all|up|test <scenario...>|down|compose <args>");
}
