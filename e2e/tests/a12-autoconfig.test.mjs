// A12. Thunderbird-style autoconfig (substitute for a real Thunderbird, which cannot be automated here): the clients
// container fetches https://autoconfig.<domain>/mail/config-v1.1.xml the way Thunderbird does, parses it, and logs in
// to every advertised server with the advertised socket type, using an IMAP+submission app password.
import { test } from "node:test";
import assert from "node:assert/strict";
import { cxJson, record, secrets } from "../lib/stack.mjs";
import { DOMAIN, appPassword, ensureSingle, userSession } from "../lib/world.mjs";

test("A12 autoconfig document is complete and every advertised server accepts the login", { timeout: 300_000 }, async () => {
	await ensureSingle();
	const user = `dave@${DOMAIN}`;
	const dave = await userSession("dave");
	const { key } = await appPassword(dave, secrets().USER_PASSWORD, ["imap", "submission"], { name: "a12 autoconfig" });
	const r = cxJson(["python3", "/e2e/scripts/autoconfig.py", user, key]);
	const types = r.servers.map((s) => `${s.type}:${s.port}:${s.socketType}`);
	const failed = r.servers.filter((s) => s.error || !["OK", "235"].includes(s.login));
	const ok = r.status === 200 && types.some((t) => t.startsWith("imap:")) && types.some((t) => t.startsWith("smtp:")) && failed.length === 0;
	record("A12", ok ? "pass" : "fail", { part: "autoconfig", httpStatus: r.status, contentType: r.contentType, domain: r.domain, servers: r.servers });
	assert.equal(r.status, 200);
	assert.ok(types.some((t) => t.startsWith("imap:")), `an IMAP server is advertised: ${types}`);
	assert.ok(types.some((t) => t.startsWith("smtp:")), `an SMTP server is advertised: ${types}`);
	assert.deepEqual(failed, [], "every advertised server accepts the advertised login");
});
