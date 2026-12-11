// A3. Outbound from the web API and over submission (msmtp on 587 STARTTLS, swaks on 465 TLS); arrival at the sink
// (Mailpit) with the expected headers. Bcc-only and a meeting invite (text/calendar METHOD:REQUEST) over submission.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cx, mailpit, mailpitSearch, record, secrets } from "../lib/stack.mjs";
import { xfail } from "../lib/xfail.mjs";
import { DOMAIN, appPassword, ensureSingle, eventually, userSession } from "../lib/world.mjs";

function msmtp(user, key, port, tls, raw, recipients) {
	const conf = [
		"defaults", "auth on", "tls on", "tls_trust_file /etc/ssl/certs/ca-certificates.crt", "logfile -",
		"account e2e", "host mx.e2e.test", `port ${port}`, `tls_starttls ${tls === "starttls" ? "on" : "off"}`, `from ${user}`, `user ${user}`, `password ${key}`,
		"account default : e2e", "",
	].join("\n");
	cx(["sh", "-c", "umask 077; cat > /tmp/msmtprc"], { input: conf });
	const r = cx(["msmtp", "-C", "/tmp/msmtprc", ...(recipients.length ? recipients : ["-t"])], { input: raw, allowFail: true });
	return { exit: r.status, out: (r.stdout + r.stderr).trim().split("\n").slice(-4).join(" | ") };
}

function swaksSubmit(user, key, port, mode, args) {
	const r = cx(["swaks", "--server", "mx.e2e.test", "--port", String(port), mode === "tls" ? "--tls-on-connect" : "--tls", "--auth", "PLAIN", "--auth-user", user, "--auth-password", key, "--tls-verify", "--tls-ca-path", "/etc/ssl/certs/ca-certificates.crt", ...args], { allowFail: true });
	const lines = (r.stdout + r.stderr).split("\n").filter((l) => /^\s*<[~*-]?\s|^\s*<\*\*/.test(l)).map((l) => l.trim());
	return { exit: r.status, tail: lines.slice(-5) };
}

async function sinkHas(subject, ms = 45_000) {
	return eventually(async () => {
		const found = await mailpitSearch(`subject:"${subject}"`);
		return found.length ? found : null;
	}, ms, 1000);
}

test("A3 outbound: web API, submission 587/465, Bcc-only, meeting invite", { timeout: 600_000 }, async () => {
	const state = await ensureSingle();
	const admin = await (await import("../lib/world.mjs")).adminSession();
	await admin.json("PUT", `/api/domains/${state.domainId}/sending`, { provider: "cloudflare" });
	const tag = Date.now().toString(36);
	const alice = await userSession("alice");
	const { key, mailboxes } = await appPassword(alice, secrets().USER_PASSWORD, ["submission", "imap"]);
	const from = `alice@${DOMAIN}`;
	const results = {};

	// 1. Web API send.
	const webSubject = `e2e web send ${tag}`;
	const sent = await alice.req("POST", "/api/send", { body: { from, mailboxId: mailboxes[0].id, to: "rcpt@sink.example", cc: "cc@sink.example", subject: webSubject, text: "sent from the web API" } });
	results.webStatus = sent.status;
	const webMsg = await sinkHas(webSubject);
	assert.ok(webMsg, `web send arrived (status ${sent.status} ${sent.text.slice(0, 200)})`);
	const webFull = await mailpit(`/message/${webMsg[0].ID}`);
	const webHeaders = await mailpit(`/message/${webMsg[0].ID}/headers`);
	results.web = { from: webFull.From, to: webFull.To, cc: webFull.Cc, messageId: webFull.MessageID, dkim: !!webHeaders["Dkim-Signature"], headerNames: Object.keys(webHeaders) };

	// 2. Submission 587 STARTTLS with msmtp (envelope from headers: -t).
	const s587 = `e2e msmtp 587 ${tag}`;
	const raw587 = `From: ${from}\r\nTo: rcpt587@sink.example\r\nSubject: ${s587}\r\nMessage-ID: <m587-${tag}@e2e.test>\r\n\r\nvia msmtp 587\r\n`;
	results.msmtp587 = msmtp(from, key, 587, "starttls", raw587, []);
	const got587 = await sinkHas(s587);
	results.msmtp587.arrived = !!got587;

	// 3. Submission 465 implicit TLS with swaks.
	const s465 = `e2e swaks 465 ${tag}`;
	results.swaks465 = swaksSubmit(from, key, 465, "tls", ["--from", from, "--to", "rcpt465@sink.example", "--header", `Subject: ${s465}`, "--body", "via swaks 465"]);
	const got465 = await sinkHas(s465);
	results.swaks465.arrived = !!got465;
	if (got465) {
		const h = await mailpit(`/message/${got465[0].ID}/headers`);
		results.swaks465.headers = { from: h.From, messageId: h["Message-Id"], received: (h.Received ?? []).length, xMailer: h["X-Mailer"] };
	}

	// 4. Bcc-only over submission (documented as refused).
	const sBcc = `e2e bcc-only ${tag}`;
	results.bccOnly = swaksSubmit(from, key, 465, "tls", ["--from", from, "--to", "hidden@sink.example", "--header", `Subject: ${sBcc}`, "--header", "To: undisclosed-recipients:;", "--body", "bcc only"]);
	results.bccOnly.arrived = !!(await sinkHas(sBcc, 15_000));

	// 5. Meeting invite (text/calendar; method=REQUEST) over submission.
	const sInv = `e2e invite ${tag}`;
	const ics = [
		"BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//e2e//swaks//EN", "METHOD:REQUEST", "BEGIN:VEVENT", `UID:${tag}@e2e.test`,
		"DTSTAMP:20261211T090000Z", "DTSTART:20261220T140000Z", "DTEND:20261220T150000Z", `SUMMARY:${sInv}`,
		`ORGANIZER:mailto:${from}`, "ATTENDEE;RSVP=TRUE;PARTSTAT=NEEDS-ACTION:mailto:guest@sink.example", "END:VEVENT", "END:VCALENDAR",
	].join("\r\n");
	const invRaw = [
		`From: ${from}`, "To: guest@sink.example", `Subject: ${sInv}`, `Message-ID: <inv-${tag}@e2e.test>`, "MIME-Version: 1.0",
		'Content-Type: multipart/alternative; boundary="b"', "", "--b", "Content-Type: text/plain", "", "You are invited", "--b",
		'Content-Type: text/calendar; charset=utf-8; method=REQUEST', "", ics, "--b--", "",
	].join("\r\n");
	const invRun = cx(["swaks", "--server", "mx.e2e.test", "--port", "587", "--tls", "--auth", "PLAIN", "--auth-user", from, "--auth-password", key, "--from", from, "--to", "guest@sink.example", "--data", "-"], { input: invRaw, allowFail: true });
	results.invite = { exit: invRun.status, tail: (invRun.stdout + invRun.stderr).split("\n").filter((l) => /^\s*<[~*-]?\s|^\s*<\*\*/.test(l)).map((l) => l.trim()).slice(-4) };
	const gotInv = await sinkHas(sInv, 20_000);
	results.invite.arrived = !!gotInv;
	if (gotInv) {
		const m = await mailpit(`/message/${gotInv[0].ID}`);
		const raw = await (await import("../lib/stack.mjs")).rawHttp({ host: "127.0.0.1", port: 18025, path: `/api/v1/message/${gotInv[0].ID}/raw` });
		results.invite.calendarPartKept = /text\/calendar/i.test(raw.text);
		results.invite.methodRequestKept = /METHOD:REQUEST/.test(raw.text) && /method=REQUEST/i.test(raw.text);
		results.invite.attachments = (m.Attachments ?? []).map((a) => a.ContentType);
	}

	record("A3", "observed", results);
	assert.equal(results.webStatus, 200);
	assert.ok(results.msmtp587.arrived, `msmtp 587: ${results.msmtp587.out}`);
	assert.ok(results.swaks465.arrived, `swaks 465: ${results.swaks465.tail.join(" | ")}`);
	assert.equal(results.web.from?.Address, from);
	// Known defects, kept visible as expected failures (see e2e/README.md, defects D-BCC, D-INVITE, D-MSGID).
	await xfail("D-BCC: Bcc-only submission refused (documented in deploy-docker.md)", "A3", () => assert.ok(results.bccOnly.arrived, results.bccOnly.tail.join(" | ")));
	await xfail("D-INVITE: text/calendar METHOD:REQUEST re-composed into a plain attachment without method=", "A3", () => assert.ok(results.invite.methodRequestKept, JSON.stringify(results.invite)));
	await xfail("D-MSGID: submission replaces the client's Message-ID", "A3", () => assert.match(String(results.swaks465.headers?.messageId ?? ""), /^<(?!.*-.*-.*-)/));
});
