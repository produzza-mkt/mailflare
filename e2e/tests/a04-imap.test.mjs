// A4. IMAP with two unrelated clients (mbsync/isync in C, Python imaplib): full sync of a few hundred messages with
// large attachments, compared by part checksum with the ground truth; flags, move, expunge, folder create/rename/delete,
// APPEND to Sent; IDLE push; concurrent sessions; reconnect after a server restart. Memory is sampled for A11.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appMemory, compose, cx, cxJson, memSampler, record, secrets, spawnLive, waitFor, PROJECT, COMPOSE_FILE, RUN_DIR } from "../lib/stack.mjs";
import { DOMAIN, HOST, adminSession, appPassword, ensureSingle, eventually, inbox, sql, userSession } from "../lib/world.mjs";
import { login } from "../lib/stack.mjs";
import { xfail } from "../lib/xfail.mjs";
import { join } from "node:path";

let USER = `carol@${DOMAIN}`; // replaced per run by a fresh account
const COUNT = Number(process.env.E2E_IMAP_COUNT ?? 300);
const BIG = Number(process.env.E2E_IMAP_BIG ?? 6);
const BIG_MB = Number(process.env.E2E_IMAP_BIG_MB ?? 8);

function mbsyncConf(key, dir, extra = []) {
	return [
		"IMAPAccount carol", "Host mx.e2e.test", "Port 993", `User ${USER}`, `Pass ${key}`, "SSLType IMAPS", "CertificateFile /etc/ssl/certs/ca-certificates.crt", ...extra, "",
		"IMAPStore remote", "Account carol", "",
		"MaildirStore local", `Path ${dir}/`, `Inbox ${dir}/INBOX`, "SubFolders Verbatim", "",
		"Channel carol", "Far :remote:", "Near :local:", "Patterns *", "Create Near", "Expunge Near", "Sync All", "SyncState *", "",
	].join("\n");
}

function mbsync(key, dir, extra = []) {
	cx(["sh", "-c", `mkdir -p ${dir} && umask 077 && cat > ${dir}.rc`], { input: mbsyncConf(key, dir, extra) });
	const t0 = Date.now();
	const r = cx(["mbsync", "-c", `${dir}.rc`, "-a"], { allowFail: true, timeout: 1_200_000 });
	return { exit: r.status, seconds: (Date.now() - t0) / 1000, out: (r.stdout + r.stderr).trim().split("\n").slice(-5).join(" | ") };
}

function compare(expected, actual) {
	const missing = [];
	const mismatched = [];
	for (const [mid, parts] of Object.entries(expected)) {
		const got = actual[mid];
		if (!got) missing.push(mid);
		else if (JSON.stringify(got.parts) !== JSON.stringify(parts)) mismatched.push({ mid, expected: parts.length, got: got.parts.length });
	}
	return { missing: missing.length, mismatched: mismatched.length, sampleMissing: missing.slice(0, 3), sampleMismatched: mismatched.slice(0, 3) };
}

/** Runs a command in the clients container in the background; resolves the JSON lines it printed. */
function background(args) {
	const child = spawnLive("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--env-file", join(RUN_DIR, "stack.env"), "exec", "-T", "clients", ...args]);
	let out = "";
	child.stdout.on("data", (c) => { out += c; });
	child.stderr.on("data", (c) => { out += c; });
	const done = new Promise((resolve) => child.on("exit", (code) => resolve({ code, lines: out.trim().split("\n").map((l) => { try { return JSON.parse(l); } catch { return { text: l }; } }) })));
	return { child, done, output: () => out };
}

test("A4 IMAP two-client sync, operations, IDLE, concurrency, restart", { timeout: 3_600_000 }, async (t) => {
	const state = await ensureSingle();
	const tag = Date.now().toString(36);
	// A fresh account per run, so counts do not depend on earlier runs.
	const adminS = await adminSession();
	await adminS.json("POST", "/api/accounts", { username: `imap${tag}`, domainId: state.domainId, password: secrets().USER_PASSWORD, role: "user" });
	USER = `imap${tag}@${DOMAIN}`;
	const carol = await login(HOST, USER, secrets().USER_PASSWORD);
	const { key } = await appPassword(carol, secrets().USER_PASSWORD, ["imap", "submission"]);
	const mem = memSampler(3000);
	t.after(() => mem.stop());
	const memBefore = appMemory();

	// Seed over inbound SMTP (independent sender: Python smtplib).
	const seed = cxJson(["python3", "/e2e/scripts/seed_smtp.py", USER, String(COUNT), String(BIG), String(BIG_MB), tag], { timeout: 1_800_000 });
	assert.equal(seed.sent, COUNT, `seeded ${seed.sent}: ${seed.errors.join("; ")}`);
	const mailboxId = (await inbox(carol)).mailbox.id;
	const stored = await eventually(() => {
		const n = sql(`select count(*) n from messages where mailbox_id='${mailboxId}' and subject like 'seed ${tag} #%'`)[0].n;
		return n >= COUNT ? n : null;
	}, 600_000, 3000);
	assert.ok(stored, "all seeded messages stored");
	const webList = await inbox(carol, { limit: 500 });
	record("A4", "observed", { part: "seed", seedSeconds: seed.seconds, stored, webApiListed: webList.messages.length, webApiTotal: webList.total, webApiMessageTotal: webList.messageTotal });

	// Client 1: mbsync full sync.
	const dir = `/work/mbsync-${tag}`;
	const sync1 = mbsync(key, dir);
	assert.equal(sync1.exit, 0, `mbsync: ${sync1.out}`);
	const md = cxJson(["python3", "/e2e/scripts/maildir_digest.py", dir]);
	const mdInbox = md.messages.INBOX ?? {};
	const cmpMb = compare(seed.expected, mdInbox);
	// Client 2: imaplib full fetch.
	const t0 = Date.now();
	const py = cxJson(["python3", "/e2e/scripts/imap_tool.py", "digest", USER, key, "INBOX"], { timeout: 1_200_000 });
	const pySeconds = (Date.now() - t0) / 1000;
	const cmpPy = compare(seed.expected, py.messages ?? {});
	const dbInbox = (await inbox(carol, { limit: 1, extra: "&status=received" })).messageTotal;
	record("A4", cmpMb.missing + cmpMb.mismatched + cmpPy.missing + cmpPy.mismatched === 0 ? "pass" : "fail", {
		part: "full sync", mbsyncSeconds: sync1.seconds, mbsyncInbox: Object.keys(mdInbox).length, mbsyncFolders: md.folders, cmpMb,
		imaplibSeconds: pySeconds, imaplibExists: py.exists, cmpPy, dbInbox, memAfterSync: appMemory(),
	});
	assert.equal(cmpMb.missing + cmpMb.mismatched, 0, `mbsync vs ground truth ${JSON.stringify(cmpMb)}`);
	assert.equal(cmpPy.missing + cmpPy.mismatched, 0, `imaplib vs ground truth ${JSON.stringify(cmpPy)}`);

	// Operations with imaplib, then mbsync must converge to the same state.
	const ops = cxJson(["python3", "/e2e/scripts/imap_tool.py", "ops", USER, key]);
	const sync2 = mbsync(key, dir);
	const md2 = cxJson(["python3", "/e2e/scripts/maildir_digest.py", dir]);
	const py2 = cxJson(["python3", "/e2e/scripts/imap_tool.py", "digest", USER, key, "INBOX"], { timeout: 1_200_000 });
	const flaggedInMaildir = Object.values(md2.messages.INBOX ?? {}).filter((m) => m.flags.includes("F") && m.flags.includes("S")).length;
	const webAfter = (await inbox(carol, { limit: 1, extra: "&status=received" })).messageTotal;
	const opsOk = ops.create === "OK" && ops.rename === "OK" && ops.store_seen === "OK" && (ops.uid_move === "OK" || ops.uid_copy === "OK") && ops.dest_exists_after_move === 1
		&& ops.dest_exists_after_expunge === 0 && ops.append === "OK" && ops.append_found === 1 && ops.delete_folder === "OK" && ops.list_after_delete.length === 0;
	const converged = Object.keys(md2.messages.INBOX ?? {}).length === py2.exists && py2.exists === webAfter;
	record("A4", opsOk && converged ? "pass" : "fail", { part: "operations", ops, sync2: sync2.out, mbsyncInbox: Object.keys(md2.messages.INBOX ?? {}).length, imaplibInbox: py2.exists, dbInbox: webAfter, flaggedInMaildir, mbsyncFolders: md2.folders });
	assert.ok(opsOk, `imap ops: ${JSON.stringify(ops)}`);
	assert.ok(converged, `counts mbsync=${Object.keys(md2.messages.INBOX ?? {}).length} imaplib=${py2.exists} db=${webAfter}`);
	assert.ok(flaggedInMaildir >= 1, "flags set with imaplib reached mbsync's Maildir");

	// IDLE push: new mail delivered over port 25 must be announced to an IDLE session.
	const idle = background(["python3", "/e2e/scripts/imap_tool.py", "idle", USER, key, "90"]);
	await waitFor(() => /idle_started/.test(idle.output()), 30_000, "IDLE started");
	const sentAt = Date.now();
	cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", USER, "--from", "idle@sender.example", "--header", `Subject: idle ${tag}`, "--body", "push"], { allowFail: true });
	const idleRes = await idle.done;
	const last = idleRes.lines.at(-1);
	record("A4", last?.line ? "pass" : "fail", { part: "IDLE", result: last, deliveredToNotifiedMs: last?.at ? Math.round(last.at * 1000 - sentAt) : null });
	assert.ok(last?.line, `IDLE notification: ${JSON.stringify(last)}`);

	// Concurrent sessions: 8 parallel full fetches of INBOX headers+bodies.
	const parallel = await Promise.all(Array.from({ length: 8 }, () => background(["python3", "/e2e/scripts/imap_tool.py", "digest", USER, key, "INBOX"]).done));
	const counts = parallel.map((p) => p.lines.at(-1)?.exists ?? p.lines.at(-1)?.error);
	record("A4", counts.every((c) => c === counts[0] && typeof c === "number") ? "pass" : "fail", { part: "8 concurrent sessions", counts, memAfterParallel: appMemory() });
	assert.ok(counts.every((c) => c === counts[0] && typeof c === "number"), `parallel counts ${counts}`);

	// Reconnect after a server restart, with one session held open.
	const hold = background(["python3", "/e2e/scripts/imap_tool.py", "hold", USER, key, "1", "300"]);
	await waitFor(() => /noop/.test(hold.output()), 30_000, "held session");
	const r0 = Date.now();
	compose(["restart", "app"]);
	const restartMs = Date.now() - r0;
	const held = await hold.done;
	await waitFor(() => cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", USER, key]).ok, 120_000, "IMAP back after restart");
	const backMs = Date.now() - r0;
	const sync3 = mbsync(key, dir);
	const py3 = cxJson(["python3", "/e2e/scripts/imap_tool.py", "digest", USER, key, "INBOX"], { timeout: 1_200_000 });
	record("A4", sync3.exit === 0 && py3.exists >= py2.exists ? "pass" : "fail", { part: "restart", restartMs, imapBackMs: backMs, heldSession: held.lines.slice(-2), mbsyncAfter: sync3.out, imaplibAfter: py3.exists });
	assert.equal(sync3.exit, 0, `mbsync after restart: ${sync3.out}`);
	const memStats = await mem.stop();
	// D-PIPELINE: mbsync's default (unlimited pipelining) on a mailbox above ~1000 messages: one UID FETCH per message
	// is queued, the server closes at MAX_PENDING_LINES=1000 (server/imap/framing.ts) instead of applying backpressure.
	const bigTag = `${tag}p`;
	const extraSeed = cxJson(["python3", "/e2e/scripts/seed_smtp.py", USER, "800", "0", "0", bigTag], { timeout: 1_800_000 });
	await eventually(() => sql(`select count(*) n from messages where mailbox_id='${mailboxId}' and subject like 'seed ${bigTag} #%'`)[0].n >= extraSeed.sent || null, 600_000, 3000);
	const deep = mbsync(key, `/work/mbsync-${tag}-default`);
	const capped = mbsync(key, `/work/mbsync-${tag}-depth50`, ["PipelineDepth 50"]);
	record("A4", "observed", { part: "mbsync pipelining on >1000 messages", default: deep, pipelineDepth50: capped });
	assert.equal(capped.exit, 0, `mbsync PipelineDepth 50: ${capped.out}`);
	await xfail("D-PIPELINE: mbsync default first sync of >1000 messages -> BYE Too many commands queued", "A4", () => assert.equal(deep.exit, 0, deep.out));
	record("A11", "observed", { part: "during A4 (IMAP sync)", before: memBefore, ...memStats });
});
