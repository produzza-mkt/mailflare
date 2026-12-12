// A8. Durable queue under crash and stop. Outbound goes to the sink through toxiproxy with added latency, so jobs are
// really in flight when the container is killed. Counts at the sink detect loss and duplicates; outbound_jobs shows
// stuck rows. Then SIGTERM under load with an open IMAP IDLE session: stop duration vs the stop timeout.
// Lote DRAIN: SIGTERM drains (docs/outbound-delivery.md, "Draining at shutdown"): nothing is claimed after the signal,
// sends already claimed get OUTBOUND_DRAIN_SECONDS and the container exits by itself before the compose
// stop_grace_period (40 s). This test sets the drain to 30 s: one send through the 4 s latency toxic takes about 24 s
// (six SMTP replies), so every send in flight at the signal ends sent, and the rest go out after the restart. SIGKILL
// is unchanged.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appContainerId, compose, cx, cxJson, docker, mailpitClear, mailpitSearch, record, secrets, sleep, spawnLive, startApp, toxi, waitFor, PROJECT, COMPOSE_FILE, RUN_DIR } from "../lib/stack.mjs";
import { DOMAIN, appPassword, ensureSingle, eventually, singleEnv, sql, userSession } from "../lib/world.mjs";
import { join } from "node:path";

/** OUTBOUND_DRAIN_SECONDS of the app in this test: above the ~24 s of one send through the toxic, under the 40 s stop grace. */
const DRAIN_SECONDS = 30;

function bg(args) {
	const child = spawnLive("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--env-file", join(RUN_DIR, "stack.env"), "exec", "-T", "clients", ...args]);
	let out = "";
	child.stdout.on("data", (c) => { out += c; });
	child.stderr.on("data", (c) => { out += c; });
	return { child, output: () => out, done: new Promise((r) => child.on("exit", r)) };
}

async function sinkCounts(prefix) {
	const list = await mailpitSearch(`subject:"${prefix}"`);
	const counts = {};
	for (const m of list) counts[m.Subject] = (counts[m.Subject] ?? 0) + 1;
	return counts;
}

async function round(kind, { sends = 30, inbound = 60, killAfterMs = 20000 }) {
	const tag = `${kind}-${Date.now().toString(36)}`;
	// carol never signs in by SSO, so A7 (which suspends SSO accounts) cannot disable the sender.
	const alice = await userSession("carol");
	const mb = (await alice.json("GET", "/api/mailboxes")).mailboxes[0];
	await toxi("POST", "/proxies/sink/toxics", { name: "slow", type: "latency", stream: "downstream", attributes: { latency: 4000, jitter: 0 } });
	const inboundRun = bg(["python3", "/e2e/scripts/seed_smtp.py", `bob@${DOMAIN}`, String(inbound), "0", "0", tag]);
	const accepted = [];
	// Immediate sends are delivered inside the request (no queue); scheduled sends go through OUTBOUND_QUEUE, the
	// durable queue under test. Sends are not awaited: the kill must land while jobs are claimed ('sending').
	const at = new Date(Date.now() + 6000).toISOString();
	const sendsDone = Promise.all(Array.from({ length: sends }, async (_, i) => {
		const subject = `a8 ${tag} #${i}`;
		const r = await alice.req("POST", "/api/send", { body: { from: `carol@${DOMAIN}`, mailboxId: mb.id, to: `rcpt${i}@sink.example`, subject, text: `queue test ${i}`, scheduledAt: at } }).catch((e) => ({ status: `error ${String(e.code ?? e.message).slice(0, 40)}` }));
		if (r.status === 200) accepted.push(subject);
		return r.status;
	}));
	let inFlight = [];
	const deadline = Date.now() + killAfterMs;
	while (Date.now() < deadline) {
		inFlight = sql(`select j.status, count(*) n from outbound_jobs j join messages m on m.id = j.message_id where m.subject like 'a8 ${tag}%' group by j.status`);
		if (inFlight.some((r) => r.status === "sending") && accepted.length > 0) break;
		await sleep(300);
	}
	const before = { all: sql("select status, count(*) n from outbound_jobs group by status"), thisRound: inFlight, acceptedAtKill: accepted.length };
	const t0 = Date.now();
	let stop;
	let stopEndSec = Math.ceil(Date.now() / 1000);
	if (kind === "none") {
		stop = { none: true };
	} else if (kind === "kill") {
		docker(["kill", "-s", "KILL", appContainerId()]);
		stop = { ms: Date.now() - t0 };
		stopEndSec = Math.ceil(Date.now() / 1000);
	} else {
		const id = appContainerId();
		docker(["stop", id]);
		const ms = Date.now() - t0;
		stopEndSec = Math.ceil(Date.now() / 1000);
		const exitCode = docker(["inspect", "-f", "{{.State.ExitCode}}", id]).stdout.trim();
		stop = { ms, exitCode, killedByTimeout: exitCode === "137" };
	}
	const sendResults = await sendsDone;
	await inboundRun.done;
	// The seeder can print a connection error after its JSON summary when the app stops under it: take the last line that parses.
	const seed = inboundRun.output().trim().split("\n").reverse().map((line) => { try { return JSON.parse(line); } catch { return null; } }).find((value) => value && typeof value === "object") ?? {};
	await toxi("DELETE", "/proxies/sink/toxics/slow");
	compose(["up", "-d", "--no-deps", "app"]);
	await waitFor(async () => (await (await import("../lib/stack.mjs")).rawHttp({ path: "/api/setup/status" }).catch(() => null))?.status === 200, 120_000, "app back");
	// Retries are 10 s apart, 3 retries: give the queues time to drain. Jobs claimed at the stop keep a 15 min lease
	// (LEASE_MS); the sweep resumes them once it expires, so poll until nothing is left in sending/queued (up to 17 min).
	await sleep(75_000);
	const sweepStart = Date.now();
	let sendingLeft = -1;
	while (Date.now() - sweepStart < 17 * 60_000) {
		sendingLeft = sql("select count(*) n from outbound_jobs where status in ('sending', 'queued')")[0].n;
		if (sendingLeft === 0) break;
		await sleep(10_000);
	}
	const sweepMs = Date.now() - sweepStart;
	await sleep(15_000);
	const counts = await sinkCounts(`a8 ${tag}`);
	const delivered = Object.keys(counts).length;
	const dupes = Object.entries(counts).filter(([, n]) => n > 1);
	const missing = accepted.filter((s) => !counts[s]);
	const jobs = sql("select status, count(*) n from outbound_jobs group by status");
	const sendingRows = sql("select count(*) n from outbound_jobs where status = 'sending'")[0].n;
	// Final state per job of this round: the delivery state (sent|retrying|failed|unconfirmed) or else the job status.
	const states = {};
	for (const r of sql(`select coalesce(d.state, j.status) st, count(*) n from outbound_jobs j join messages m on m.id = j.message_id left join outbound_delivery d on d.job_id = j.id where m.subject like 'a8 ${tag}%' group by 1`)) states[r.st] = r.n;
	const stuck = sql(`select j.status, m.subject from outbound_jobs j join messages m on m.id = j.message_id where m.subject like 'a8 ${tag}%' and j.status not in ('sent','delivered')`);
	// Per job: a job that did not end sent must have reached the provider (first_attempt_at, unix seconds) before the
	// stop ended: what was still queued, or claimed but not yet at the provider, goes out after the restart (2 s of
	// clock skew between the host and the Docker VM allowed). Every sent job is at the sink.
	const perJob = sql(`select coalesce(d.state, j.status) st, d.first_attempt_at fa, m.subject s from outbound_jobs j join messages m on m.id = j.message_id left join outbound_delivery d on d.job_id = j.id where m.subject like 'a8 ${tag}%'`);
	const lateNotSent = perJob.filter((r) => r.st !== "sent" && (r.fa === null || r.fa > stopEndSec + 2));
	const sentNotAtSink = perJob.filter((r) => r.st === "sent" && !counts[r.s]).length;
	const stored = sql(`select count(*) n from messages where subject like 'seed ${tag} #%'`)[0].n;
	const acceptedInbound = Object.keys(seed.expected ?? {}).length;
	const queueRows = sql("select queue, state, count(*) n from jobs group by queue, state", { db: "/data/queue.sqlite" });
	const result = { kind, sendStatuses: [...new Set(sendResults)], accepted: accepted.length, delivered, duplicates: dupes, missing: missing.length, sampleMissing: missing.slice(0, 3), jobsBefore: before, jobsAfter: jobs, stuckRows: stuck.length, sendingRows, sendingLeft, sweepMs, states, jobsOfRound: Object.values(states).reduce((a, b) => a + b, 0), stuckSample: stuck.slice(0, 5), lateNotSent: lateNotSent.length, lateNotSentSample: lateNotSent.slice(0, 5), sentNotAtSink, stopEndSec, inboundAccepted: acceptedInbound, inboundStored: stored, inboundErrors: (seed.errors ?? []).length, queueRows, stop };
	return result;
}

test("A8 durable queue: SIGKILL and SIGTERM under load", { timeout: 4_200_000 }, async () => {
	await ensureSingle();
	// Sink through toxiproxy (latency injectable): SMTP_URL points at the proxy's address.
	await toxi("DELETE", "/proxies/sink");
	await toxi("POST", "/proxies", { name: "sink", listen: "0.0.0.0:1025", upstream: "mailpit:1025", enabled: true });
	await startApp({ env: singleEnv({ SMTP_URL: "smtp://10.231.77.20:1025", OUTBOUND_DRAIN_SECONDS: String(DRAIN_SECONDS) }), volume: "mfe2e-single", wait: "http" });
	await mailpitClear();

	// Control: the same scheduled sends under the same latency, no stop. Must deliver everything, or the rounds below prove nothing.
	const control = await round("none", {});
	record("A8", control.missing === 0 && control.stuckRows === 0 ? "pass" : "fail", { part: "control (no stop)", ...control });
	assert.equal(control.missing + control.stuckRows, 0, "control round delivers every scheduled send");

	const kill = await round("kill", {});
	record("A8", kill.sendingRows === 0 && kill.duplicates.length === 0 && kill.inboundStored >= kill.inboundAccepted ? "pass" : "fail", { part: "SIGKILL mid-flight", ...kill });

	// SIGTERM under load with an open IDLE session.
	const bob = await userSession("bob");
	const { key } = await appPassword(bob, secrets().USER_PASSWORD, ["imap"]);
	const idle = bg(["python3", "/e2e/scripts/imap_tool.py", "idle", `bob@${DOMAIN}`, key, "120"]);
	await eventually(() => /idle_started/.test(idle.output()), 30_000);
	const term = await round("term", {});
	idle.child.kill();
	const idleEnd = idle.output().trim().split("\n").at(-1);
	const termDrained = term.stop.killedByTimeout === false && term.stop.exitCode === "0" && term.stop.ms <= DRAIN_SECONDS * 1000 + 10_000 && term.lateNotSent === 0 && term.sentNotAtSink === 0 && (term.states.sent ?? 0) === 30;
	record("A8", term.sendingRows === 0 && term.duplicates.length === 0 && term.inboundStored >= term.inboundAccepted && termDrained ? "pass" : "fail", { part: "SIGTERM under load + IDLE (drain)", ...term, idleSessionEnd: idleEnd });

	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	assert.equal(kill.inboundStored >= kill.inboundAccepted, true, "no accepted inbound message lost after SIGKILL");
	assert.equal(term.inboundStored >= term.inboundAccepted, true, "no accepted inbound message lost after SIGTERM");
	assert.equal(kill.duplicates.length + term.duplicates.length, 0, "nothing sent twice");
	// Hard criteria (lease + sweep): nothing stays in sending; every job ends sent, retrying, failed or unconfirmed; no
	// duplicate at the sink; sent + unconfirmed + failed + retrying account for all 30 (nothing vanishes).
	for (const r of [kill, term]) {
		const ctx = JSON.stringify({ states: r.states, sendingRows: r.sendingRows, sweepMs: r.sweepMs, duplicates: r.duplicates });
		assert.equal(r.sendingRows, 0, `${r.kind}: no job left in sending ${ctx}`);
		assert.equal(r.accepted, 30, `${r.kind}: all 30 sends accepted`);
		const other = Object.keys(r.states).filter((k) => !["sent", "retrying", "failed", "unconfirmed"].includes(k));
		assert.deepEqual(other, [], `${r.kind}: every job in a terminal or visible state ${ctx}`);
		assert.equal(r.duplicates.length, 0, `${r.kind}: no duplicate at the sink ${ctx}`);
		assert.equal((r.states.sent ?? 0) + (r.states.unconfirmed ?? 0) + (r.states.failed ?? 0) + (r.states.retrying ?? 0), 30, `${r.kind}: sent + unconfirmed + failed + retrying = 30 ${ctx}`);
	}
	// Drain (SIGTERM only): the app exits by itself within the drain time (not killed at the grace period), nothing that
	// had not reached the provider before the stop ended is lost or unconfirmed, and every sent job is at the sink.
	const termCtx = JSON.stringify({ stop: term.stop, states: term.states, lateNotSentSample: term.lateNotSentSample, sentNotAtSink: term.sentNotAtSink });
	assert.equal(term.stop.killedByTimeout, false, `term: the app exits by itself, not killed at the stop timeout ${termCtx}`);
	assert.equal(term.stop.exitCode, "0", `term: exit code 0 ${termCtx}`);
	assert.ok(term.stop.ms <= DRAIN_SECONDS * 1000 + 10_000, `term: stopped within the drain time + 10 s ${termCtx}`);
	assert.equal(term.lateNotSent, 0, `term: every job queued (or not yet at the provider) at the stop is sent after the restart ${termCtx}`);
	assert.equal(term.sentNotAtSink, 0, `term: every sent job is at the sink ${termCtx}`);
	// The drain itself: the sends in flight at the signal finished within it, and the queued ones went out after the
	// restart, so nothing is unconfirmed. (Before the drain, the same round ended 30 of 30 unconfirmed.)
	assert.equal(term.states.unconfirmed ?? 0, 0, `term: no send cut off by the stop ${termCtx}`);
	assert.equal(term.states.sent ?? 0, 30, `term: all 30 sent ${termCtx}`);
});
