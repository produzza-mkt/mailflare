// A11. Memory at a lower container limit. The A4 numbers come from the 1 GB default; here the same heavy load (8
// parallel full IMAP fetches of the largest mailbox, ~130 MB with attachments) runs under 512 MB and 384 MB limits.
// What counts: OOM kills, container restarts, whether the clients still get complete answers, and RSS peaks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { appContainerId, appMemory, docker, memSampler, record, secrets, spawnLive, startApp, PROJECT, COMPOSE_FILE, RUN_DIR } from "../lib/stack.mjs";
import { appPassword, ensureSingle, singleEnv, sql } from "../lib/world.mjs";
import { login } from "../lib/stack.mjs";
import { xfail } from "../lib/xfail.mjs";

function background(args) {
	const child = spawnLive("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--env-file", join(RUN_DIR, "stack.env"), "exec", "-T", "clients", ...args]);
	let out = "";
	child.stdout.on("data", (c) => { out += c; });
	child.stderr.on("data", (c) => { out += c; });
	return new Promise((resolve) => child.on("exit", () => { const last = out.trim().split("\n").at(-1); try { resolve(JSON.parse(last)); } catch { resolve({ error: last?.slice(0, 200) }); } }));
}

test("A11 memory under 512 MB and 384 MB limits", { timeout: 2_400_000 }, async () => {
	await ensureSingle();
	// The largest mailbox on the volume (an A4 account).
	const big = sql("select u.email, count(*) n from messages m join mailboxes b on b.id = m.mailbox_id join users u on u.id = b.user_id group by u.email order by n desc limit 1")[0];
	assert.ok(big && big.n >= 300, `a mailbox with >= 300 messages (run a04 first): ${JSON.stringify(big)}`);
	const results = {};
	for (const limit of ["512m", "384m"]) {
		await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http", extraComposeEnv: { APP_MEM_LIMIT: limit } });
		const s = await login("mail.e2e.test", big.email, secrets().USER_PASSWORD);
		const { key } = await appPassword(s, secrets().USER_PASSWORD, ["imap"], { name: `a11 ${limit}` });
		const id = appContainerId();
		const mem = memSampler(2000);
		const t0 = Date.now();
		const runs = await Promise.all(Array.from({ length: 8 }, () => background(["python3", "/e2e/scripts/imap_tool.py", "digest", big.email, key, "INBOX"])));
		const stats = await mem.stop();
		const inspect = docker(["inspect", "-f", "{{.State.OOMKilled}} {{.RestartCount}} {{.State.Status}} {{.State.StartedAt}}", id], { allowFail: true }).stdout.trim();
		results[limit] = { seconds: Math.round((Date.now() - t0) / 1000), exists: runs.map((r) => r.exists ?? r.error), allSameCount: runs.every((r) => typeof r.exists === "number" && r.exists === runs[0].exists), inspect, after: appMemory(), ...stats };
	}
	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	record("A11", "observed", { part: "8 parallel full fetches under lower limits", mailbox: { messages: big.n }, results });
	// 384 MB is below any limit we would deploy with: observed only. 512 MB without swap is a plausible small deploy, and
	// one user with 8 IMAP connections should not be able to kill the process there.
	const r512 = results["512m"];
	await xfail("D-OOM: 8 parallel full IMAP fetches by one user OOM-kill the app at 512 MB (no swap)", "A11", () => {
		assert.ok(!r512.inspect.startsWith("true"), `OOMKilled: ${r512.inspect}`);
		assert.ok(r512.allSameCount, JSON.stringify(r512.exists.slice(0, 2)));
	});
});
