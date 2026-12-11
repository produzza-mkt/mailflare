// A5. CalDAV round trip with the python caldav library, CardDAV with vdirsyncer, and app-password protocol scoping
// across IMAP, submission, DAV and JMAP (each key must work only on its own protocols).
import { test } from "node:test";
import assert from "node:assert/strict";
import { cx, cxJson, record, secrets } from "../lib/stack.mjs";
import { DOMAIN, appPassword, ensureSingle, eventually, userSession } from "../lib/world.mjs";
import { jmapSession } from "../lib/jmap.mjs";

const USER = `dave@${DOMAIN}`;

function submissionAuth(key) {
	const r = cx(["swaks", "--server", "mx.e2e.test", "--port", "465", "--tls-on-connect", "--auth", "PLAIN", "--auth-user", USER, "--auth-password", key, "--quit-after", "AUTH"], { allowFail: true });
	return r.status === 0;
}

test("A5 CalDAV/CardDAV round trip and per-protocol app passwords", { timeout: 900_000 }, async () => {
	await ensureSingle();
	const dave = await userSession("dave");
	const pw = secrets().USER_PASSWORD;
	const offered = (await dave.json("GET", "/api/app-passwords")).availableProtocols;
	const davProto = offered.find((p) => /dav|calendar/i.test(p));
	assert.ok(davProto, `a DAV protocol is offered: ${offered}`);
	const keys = {};
	for (const proto of ["imap", "submission", "jmap", davProto]) keys[proto] = (await appPassword(dave, pw, [proto], { name: `only ${proto}` })).key;

	// CalDAV round trip (python caldav).
	const cal = cxJson(["python3", "/e2e/scripts/dav_tool.py", "roundtrip", USER, keys[davProto]]);
	assert.ok(cal.read_back, `caldav: ${JSON.stringify(cal)}`);
	const events = await eventually(async () => {
		const res = await dave.json("GET", `/api/calendar/events?from=${encodeURIComponent("2026-12-01T00:00:00Z")}&to=${encodeURIComponent("2027-02-01T00:00:00Z")}`);
		const list = res.events ?? res;
		return Array.isArray(list) && list.some((e) => e.title === "e2e caldav event") ? list : null;
	}, 20_000);
	// And the other direction: an event created in the web app is seen by the CalDAV client.
	await dave.json("POST", "/api/calendar/events", { title: "e2e web event", startsAt: "2026-12-23T10:00:00.000Z", endsAt: "2026-12-23T11:00:00.000Z" });
	const cal2 = cxJson(["python3", "/e2e/scripts/dav_tool.py", "roundtrip", USER, keys[davProto]]);
	record("A5", events && cal2.summaries?.includes("e2e web event") ? "pass" : "fail", { part: "caldav", cal, webSeesDeviceEvent: !!events, deviceSeesWebEvent: cal2.summaries });
	assert.ok(events, "web API lists the event created over CalDAV");
	assert.ok(cal2.summaries?.includes("e2e web event"), "CalDAV client lists the event created on the web");

	// CardDAV with vdirsyncer (discover + two-way sync against a local vdir).
	const tag = Date.now().toString(36);
	const dir = `/work/vds-${tag}`;
	const me = await dave.json("GET", "/api/auth/me").catch(() => null);
	const userId = me?.user?.id ?? me?.id;
	const conf = [
		"[general]", `status_path = "${dir}/status/"`, "",
		"[pair contacts]", 'a = "local"', 'b = "remote"', "collections = null", 'conflict_resolution = "b wins"', "",
		"[storage local]", 'type = "filesystem"', `path = "${dir}/contacts/"`, 'fileext = ".vcf"', "",
		"[storage remote]", 'type = "carddav"', `url = "https://mail.e2e.test/dav/addressbooks/${userId}/default/"`, `username = "${USER}"`, `password = "${keys[davProto]}"`, "",
	].join("\n");
	cx(["sh", "-c", `mkdir -p ${dir}/contacts && umask 077 && cat > ${dir}/config`], { input: conf });
	const disc = cx(["sh", "-c", `yes | vdirsyncer -c ${dir}/config discover contacts && vdirsyncer -c ${dir}/config sync`], { allowFail: true });
	const vcf = ["BEGIN:VCARD", "VERSION:3.0", `UID:e2e-${tag}`, `FN:E2E Card ${tag}`, `EMAIL:card-${tag}@external.example`, "END:VCARD", ""].join("\r\n");
	cx(["sh", "-c", `cat > ${dir}/contacts/e2e-${tag}.vcf && vdirsyncer -c ${dir}/config sync`], { input: vcf, allowFail: true });
	// The web contacts list is per mailbox (GET /api/contacts?mailboxId=&q=).
	const mailboxId = (await dave.json("GET", "/api/mailboxes")).mailboxes.find((m) => m.address === USER || m.email === USER)?.id ?? (await dave.json("GET", "/api/mailboxes")).mailboxes[0]?.id;
	const contacts = await eventually(async () => {
		const res = await dave.req("GET", `/api/contacts?mailboxId=${encodeURIComponent(mailboxId)}&q=${encodeURIComponent(`card-${tag}`)}&limit=50`);
		return res.status === 200 && res.text.includes(`card-${tag}@external.example`) ? true : null;
	}, 20_000);
	record("A5", contacts ? "pass" : "fail", { part: "carddav (vdirsyncer)", userId, discover: (disc.stdout + disc.stderr).trim().split("\n").slice(-4).join(" | "), contactVisibleOnWeb: !!contacts });
	assert.ok(contacts, `vdirsyncer contact reached the web app: ${disc.stdout.slice(-500)} ${disc.stderr.slice(-500)}`);

	// Scoping matrix: each key on each protocol.
	const matrix = {};
	for (const [proto, key] of Object.entries(keys)) {
		const j = await jmapSession(USER, key);
		matrix[proto] = {
			imap: cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", USER, key]).ok,
			submission: submissionAuth(key),
			dav: cxJson(["python3", "/e2e/scripts/dav_tool.py", "probe", USER, key]).status,
			jmap: j.status,
		};
		// Wrong-protocol attempts spend the per-address guess budget (10 a minute): pace them.
		await new Promise((r) => setTimeout(r, 25_000));
	}
	const ok = matrix.imap.imap && !matrix.imap.submission && matrix.imap.dav >= 400 && matrix.imap.jmap >= 400
		&& !matrix.submission.imap && matrix.submission.submission && matrix.submission.dav >= 400 && matrix.submission.jmap >= 400
		&& !matrix.jmap.imap && !matrix.jmap.submission && matrix.jmap.dav >= 400 && matrix.jmap.jmap === 200
		&& !matrix[davProto].imap && !matrix[davProto].submission && matrix[davProto].dav === 207 && matrix[davProto].jmap >= 400;
	record("A5", ok ? "pass" : "fail", { part: "protocol scoping", offered, matrix });
	assert.ok(ok, `scoping matrix ${JSON.stringify(matrix)}`);
});
