// A2. Inbound via the signed webhook and via inbound SMTP (swaks); stored and visible over web API, JMAP and IMAP
// (Python imaplib). Mail to an unknown address and catch-all behaviour are recorded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cx, cxJson, record } from "../lib/stack.mjs";
import { DOMAIN, adminSession, appPassword, deliverWebhook, ensureSingle, eventually, inbox, rawMessage, sql, userSession } from "../lib/world.mjs";
import { jmapSession, jmapSubjects } from "../lib/jmap.mjs";
import { xfail } from "../lib/xfail.mjs";
import { secrets } from "../lib/stack.mjs";

function swaks(args) {
	const r = cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--helo", "sender.example", ...args], { allowFail: true });
	const transcript = r.stdout + r.stderr;
	const serverLines = transcript.split("\n").filter((l) => /^\s*<[~*-]?\s/.test(l) || /^\s*<\*\*/.test(l)).map((l) => l.trim());
	return { exit: r.status, serverLines, tail: serverLines.slice(-6) };
}

test("A2 inbound: webhook + SMTP, visible on web, JMAP, IMAP; unknown address; catch-all", { timeout: 600_000 }, async () => {
	await ensureSingle();
	const tag = Date.now().toString(36);
	const alice = await userSession("alice");
	const { key } = await appPassword(alice, secrets().USER_PASSWORD, ["imap", "jmap"]);

	// 1. Signed webhook (relay path).
	const whSubject = `e2e webhook ${tag}`;
	const wh = await deliverWebhook({ from: "relay@sender.example", to: `alice@${DOMAIN}`, raw: rawMessage({ from: "relay@sender.example", to: `alice@${DOMAIN}`, subject: whSubject, messageId: `<wh-${tag}@sender.example>` }) });
	assert.equal(wh.status, 200, `webhook: ${wh.text}`);
	// A bad signature is refused.
	const bad = await deliverWebhook({ from: "relay@sender.example", to: `alice@${DOMAIN}`, raw: rawMessage({ from: "relay@sender.example", to: `alice@${DOMAIN}`, subject: "forged" }), secret: "wrong-secret-0123456789abcdef" });
	assert.equal(bad.status, 401);

	// 2. Inbound SMTP on port 25 (swaks).
	const smtpSubject = `e2e smtp ${tag}`;
	const s = swaks(["--to", `alice@${DOMAIN}`, "--from", "someone@sender.example", "--header", `Subject: ${smtpSubject}`, "--header", `Message-Id: <smtp-${tag}@sender.example>`, "--body", "hello over port 25"]);
	assert.equal(s.exit, 0, `swaks: ${s.tail.join(" | ")}`);

	// 3. Visible in the web API.
	const web = await eventually(async () => {
		const { messages } = await inbox(alice);
		const subjects = messages.map((m) => m.subject);
		return subjects.includes(whSubject) && subjects.includes(smtpSubject) ? subjects : null;
	}, 60_000);
	assert.ok(web, "both messages in the web API");

	// 4. JMAP.
	const j = await jmapSession(`alice@${DOMAIN}`, key);
	assert.equal(j.status, 200, `jmap session: ${j.text}`);
	const js = await jmapSubjects(j, 50);
	const jsubjects = js.list.map((e) => e.subject);
	assert.ok(jsubjects.includes(whSubject) && jsubjects.includes(smtpSubject), `jmap subjects ${jsubjects.slice(0, 10)}`);

	// 5. IMAP (Python imaplib).
	const im = cxJson(["python3", "/e2e/scripts/imap_tool.py", "digest", `alice@${DOMAIN}`, key, "INBOX"]);
	const isubjects = Object.values(im.messages ?? {}).map((m) => m.subject);
	assert.ok(isubjects.includes(whSubject) && isubjects.includes(smtpSubject), `imap: ${JSON.stringify(im).slice(0, 400)}`);
	record("A2", "pass", { part: "delivery+visibility", webhook: wh.json(), smtp: s.tail, jmapTotal: js.total, imapExists: im.exists });

	// 6. Unknown address, no catch-all: what happens at SMTP and at the webhook?
	const unknownSmtp = swaks(["--to", `nobody-${tag}@${DOMAIN}`, "--from", "someone@sender.example", "--header", `Subject: unknown ${tag}`, "--body", "to nobody"]);
	const unknownWh = await deliverWebhook({ from: "relay@sender.example", to: `nobody-wh-${tag}@${DOMAIN}`, raw: rawMessage({ from: "relay@sender.example", to: `nobody-wh-${tag}@${DOMAIN}`, subject: `unknown wh ${tag}` }) });
	await new Promise((r) => setTimeout(r, 4000));
	const storedUnknown = sql(`select count(*) as n from messages where subject like 'unknown%${tag}'`)[0].n;
	const deadDir = cx(["sh", "-c", "true"]).status; // placeholder to keep exec warm
	record("A2", "observed", { part: "unknown address (no catch-all)", smtpExit: unknownSmtp.exit, smtpServer: unknownSmtp.tail, webhookStatus: unknownWh.status, webhookBody: unknownWh.json() ?? unknownWh.text, storedRows: storedUnknown, deadDir });
	// D-UNKNOWN: an unknown local part on a hosted domain is accepted (250) and then dropped; the sender never learns.
	await xfail("D-UNKNOWN: unknown recipient accepted with 250 then silently dropped", "A2", () => assert.ok(unknownSmtp.serverLines.some((l) => /^<S*s+55d/.test(l)), unknownSmtp.tail.join(" | ")));

	// 7. Catch-all: a domain rule that stores every recipient of the domain in admin's mailbox.
	const admin = await adminSession();
	const domains = (await admin.json("GET", "/api/domains")).domains;
	const domainId = domains.find((d) => d.hostname === DOMAIN).id;
	const adminMb = (await admin.json("GET", "/api/mailboxes")).mailboxes.find((m) => m.localPart === "admin");
	const rule = await admin.req("POST", "/api/routing-rules/domain", { body: { domainId, name: "catch-all", matchField: "recipient", matchOperator: "ends_with", matchValue: `@${DOMAIN}`, action: "store", mailboxId: adminMb.id } });
	const caSmtp = swaks(["--to", `ghost-${tag}@${DOMAIN}`, "--from", "someone@sender.example", "--header", `Subject: catchall ${tag}`, "--body", "to the catch-all"]);
	const arrived = await eventually(async () => {
		const res = await admin.json("GET", `/api/messages?mailboxId=${adminMb.id}&folder=inbox&limit=100`);
		return (res.messages ?? []).some((m) => m.subject === `catchall ${tag}`);
	}, 30_000);
	// Does the catch-all swallow mail for real mailboxes too? (rule order: real mailbox should win)
	const realSubject = `real-with-catchall ${tag}`;
	swaks(["--to", `bob@${DOMAIN}`, "--from", "someone@sender.example", "--header", `Subject: ${realSubject}`, "--body", "to bob"]);
	const bob = await userSession("bob");
	const bobGot = await eventually(async () => (await inbox(bob)).messages.some((m) => m.subject === realSubject), 30_000);
	// Clean up the rule so later scenarios see unknown-address behaviour again.
	const ruleId = rule.json()?.rule?.id ?? rule.json()?.id;
	if (ruleId) await admin.req("DELETE", `/api/routing-rules/domain/${ruleId}`);
	record("A2", arrived && bobGot ? "pass" : "fail", { part: "catch-all", ruleStatus: rule.status, ruleBody: rule.text.slice(0, 300), smtp: caSmtp.tail, storedInAdmin: !!arrived, realMailboxStillGetsMail: !!bobGot });
	assert.ok(arrived, "catch-all stored the mail");
	assert.ok(bobGot, "real mailbox still receives with catch-all on");
});
