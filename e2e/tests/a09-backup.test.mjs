// A9. Backup and restore. (1) The product's own backup (Admin -> Backups), downloaded and restored into a fresh
// container on a new volume; (2) a plain copy of the stopped volume started as a new container. Both are compared with
// the source: users, mail (and its bodies over IMAP), calendar, contacts, drive, app passwords, OIDC bindings, the
// fork tables and queue.sqlite.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appContainerId, compose, cxJson, docker, record, secrets, startApp, web } from "../lib/stack.mjs";
import { DOMAIN, HOST, adminSession, appPassword, ensureSingle, runSetup, saveState, loadState, singleEnv, sql, userSession } from "../lib/world.mjs";

const TABLES = ["users", "mailboxes", "messages", "message_attachments", "calendar_events", "contacts", "drive_items", "api_keys", "oidc_identities", "oidc_refresh_tokens", "imap_message_flags", "audit_logs"];

function snapshot() {
	const out = {};
	for (const t of TABLES) {
		try { out[t] = sql(`select count(*) n from ${t}`)[0].n; } catch (e) { out[t] = `err: ${String(e.message).split("\n").find((l) => /SqliteError/.test(l)) ?? "?"}`; }
	}
	const q = docker(["exec", appContainerId(), "sh", "-c", "ls -la /data; ls /data/blobs | head -20"], { allowFail: true }).stdout;
	out.dataDir = q.split("\n").filter((l) => /sqlite|blobs/.test(l)).map((l) => l.trim().split(/\s+/).slice(-1)[0]);
	try { out.queueJobs = sql("select count(*) n from jobs", { db: "/data/queue.sqlite" })[0].n; } catch { out.queueJobs = "no queue.sqlite"; }
	return out;
}

/** What a client sees: carol's INBOX over IMAP (bodies and attachments come from blob storage, not the database). */
function imapView(key) {
	const r = cxJson(["python3", "/e2e/scripts/imap_tool.py", "digest", `carol@${DOMAIN}`, key, "INBOX"], { allowFail: true, timeout: 600_000 });
	if (r.error) return { error: r.error };
	const msgs = Object.values(r.messages ?? {});
	return { exists: r.exists, withParts: msgs.filter((m) => m.parts.length > 0).length, bigSizes: msgs.filter((m) => m.size > 1e6).length };
}

function multipart(field, filename, buf) {
	const boundary = `----e2e${Date.now()}`;
	const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
	return { body: Buffer.concat([head, buf, Buffer.from(`\r\n--${boundary}--\r\n`)]), type: `multipart/form-data; boundary=${boundary}` };
}

test("A9 backup/restore: product backup into a fresh container, and plain volume copy", { timeout: 1_800_000 }, async () => {
	await ensureSingle();
	const carol = await userSession("carol");
	const { key } = await appPassword(carol, secrets().USER_PASSWORD, ["imap"], { name: "a9 survives restore?" });
	const admin = await adminSession();
	// Some drive and calendar data of the admin.
	const started = await admin.json("POST", "/api/drive/upload", { name: "a9.txt", size: 9, contentType: "text/plain" });
	if (!started.item) {
		await admin.req("PUT", `/api/drive/upload/${started.id}?part=1`, { body: Buffer.from("a9 drive!"), headers: { "Content-Type": "application/octet-stream" } });
		await admin.json("POST", `/api/drive/upload/${started.id}`, {});
	}
	await admin.json("POST", "/api/calendar/events", { title: "a9 event", startsAt: "2027-01-05T10:00:00.000Z", endsAt: "2027-01-05T11:00:00.000Z" });
	const source = snapshot();
	const sourceImap = imapView(key);

	// 1. Product backup.
	const b = await admin.req("POST", "/api/backups", { body: {} });
	assert.equal(b.status, 200, `backup: ${b.text}`);
	const backupId = b.json().backupId;
	const list = await admin.json("GET", "/api/backups");
	const meta = (list.backups ?? []).find((x) => x.id === backupId);
	const dl = await admin.req("GET", `/api/backups/${backupId}/download`);
	assert.equal(dl.status, 200, `download: ${dl.status} ${dl.text.slice(0, 200)}`);
	const backupBytes = dl.body;

	// Fresh container, new volume, setup, then restore the uploaded file.
	const sourceState = loadState();
	docker(["volume", "rm", "-f", "mfe2e-restore"], { allowFail: true });
	await startApp({ env: singleEnv(), volume: "mfe2e-restore", wait: "http" });
	const reg = await runSetup();
	assert.equal(reg.status, 200, `fresh setup: ${reg.text}`);
	const freshAdmin = await adminSession();
	const mp = multipart("backup", "backup.json", backupBytes);
	const restore = await freshAdmin.req("POST", "/api/backups/restore", { body: mp.body, headers: { "Content-Type": mp.type } });
	const restored = snapshot();
	let restoredImap = { skipped: true };
	let carolLogin = null;
	try {
		carolLogin = (await userSession("carol")) ? "ok" : "no";
		restoredImap = imapView(key);
	} catch (e) {
		carolLogin = String(e.message).slice(0, 200);
	}
	// An attachment download after the restore (attachments live in blob storage, outside the product backup).
	const attachmentProbe = await (async () => {
		try {
			const row = sql("select a.id aid, a.message_id mid, u.email from message_attachments a join messages m on m.id = a.message_id join mailboxes b on b.id = m.mailbox_id join users u on u.id = b.user_id where u.role = 'user' limit 1")[0];
			if (!row) return { noAttachmentRow: true };
			const { login } = await import("../lib/stack.mjs");
			const c = await login(HOST, row.email, secrets().USER_PASSWORD);
			const res = await c.req("GET", `/api/messages/${row.mid}/attachments/${row.aid}`);
			return { owner: row.email, download: res.status, bytes: res.body?.length ?? null };
		} catch (e) { return { error: String(e.message).slice(0, 200) }; }
	})();
	record("A9", "observed", { part: "product backup -> fresh container", backupMeta: meta ? { status: meta.status, size: meta.size ?? meta.sizeBytes, groups: meta.tableGroups ?? meta.groups } : null, backupBytes: backupBytes.length, restoreStatus: restore.status, restoreBody: restore.text.slice(0, 300), source, restored, sourceImap, restoredImap, carolLogin, attachmentProbe });

	// 2. Plain volume copy while stopped.
	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	saveState(sourceState);
	compose(["stop", "app"]);
	docker(["volume", "rm", "-f", "mfe2e-copy"], { allowFail: true });
	docker(["volume", "create", "--label", "mfe2e=1", "mfe2e-copy"]);
	docker(["run", "--rm", "-v", "mfe2e-single:/from:ro", "-v", "mfe2e-copy:/to", "mfe2e-clients:local", "sh", "-c", "cp -a /from/. /to/"]);
	await startApp({ env: singleEnv(), volume: "mfe2e-copy", wait: "http" });
	const copy = snapshot();
	const copyImap = imapView(key);
	const same = TABLES.every((t) => copy[t] === source[t] || t === "audit_logs");
	record("A9", same && copyImap.exists === sourceImap.exists ? "pass" : "fail", { part: "volume copy", copy, copyImap, sourceImap });
	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	assert.ok(same, `volume copy differs: ${JSON.stringify({ source, copy })}`);
	assert.equal(copyImap.exists, sourceImap.exists);
	assert.equal(restore.status, 200, `restore: ${restore.text.slice(0, 300)}`);
});
