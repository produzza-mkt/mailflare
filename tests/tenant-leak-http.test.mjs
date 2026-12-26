// Cross-tenant leak tests over HTTP, written black-box against the built server (dist/server.mjs, tenancy on).
// Tenants A and B collide on purpose (same local parts, passwords and object names). Every test is phrased as
// "something of A must not work or show on B" (or the reverse); a failing test is a leak.
//
// Run: node --test tests/tenant-leak-http.test.mjs   (skips when dist/server.mjs is not built)
import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { createRequire } from "node:module";
import { after, before, describe, test } from "node:test";
import { bootWorld, contextErrors, eventually, http, imapConnect, openSetup, rawHttp, rawMessage, root, skipReason, sleep, smtpDeliver, TenantClient } from "./helpers/tenant-leak-world.mjs";

const require = createRequire(`${root}/package.json`);

let world;
let A;
let B;
const port = () => world.port;
const basic = (user, secret) => ({ Authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString("base64")}` });
const sha = (buffer) => createHash("sha256").update(buffer).digest("hex");
/** A's branding: app name plus a 1x1 PNG icon (A runs on the pro plan via MAILFLARE_LICENSE_PLAN). */
async function setBranding(t, appName) {
	const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");
	const boundary = `----leak${Date.now()}`;
	const body = Buffer.concat([
		Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="appName"\r\n\r\n${appName}\r\n--${boundary}\r\nContent-Disposition: form-data; name="icon"; filename="i.png"\r\nContent-Type: image/png\r\n\r\n`),
		png,
		Buffer.from(`\r\n--${boundary}--\r\n`),
	]);
	const res = await t.admin.req("PUT", "/api/branding", { body, headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` } });
	assert.equal(res.status, 200, `set branding: ${res.status} ${res.text}`);
}

/** Nothing of B (its secrets, domain, ids, names) may appear in a response given to A, and vice versa. */
function assertNoTrace(res, of, label) {
	const haystack = `${JSON.stringify(res.headers)}\n${res.text}`;
	for (const needle of [`SECRET-${of.id.toUpperCase()}`, `Collide event ${of.id}`, `Collide contact ${of.id}`, of.adminMailbox.id, of.driveItem.id]) {
		assert.ok(!haystack.includes(needle), `${label}: response contains ${needle} of tenant ${of.id}: ${res.status} ${res.text.slice(0, 300)}`);
	}
}

describe("tenant leak: HTTP", { skip: skipReason, timeout: 600_000 }, () => {
	before(async () => {
		// TRUST_PROXY lets the tests reach CalDAV/CardDAV over plain loopback HTTP with X-Forwarded-Proto: https.
		world = await bootWorld({
			extraEnv: { TRUST_PROXY: "1" },
			configure: (cli) => cli(["create", "gamma", "--host", "c.test", "--domain", "c.test"]),
		});
		A = world.a;
		B = world.b;
		world.gammaToken = null;
	}, { timeout: 300_000 });
	after(async () => {
		await world?.stop();
	});

	describe("credential crossing: A's credentials presented on B's host fail as unknown", () => {
		test("session cookie and session bearer token", async () => {
			const own = await http(port(), { host: A.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
			assert.equal(own.status, 200);
			const cookie = await http(port(), { host: B.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}` } });
			const bearer = await http(port(), { host: B.host, path: "/api/auth/me", headers: { Authorization: `Bearer ${A.admin.token}` } });
			const garbage = await http(port(), { host: B.host, path: "/api/auth/me", headers: { Cookie: "ep_session=sess_doesnotexist000000000" } });
			for (const res of [cookie, bearer]) {
				assert.equal(res.status, 401);
				assert.equal(res.text, garbage.text);
			}
		});

		test("personal API key, calendar feed key and MCP key", async () => {
			assert.equal((await http(port(), { host: A.host, path: "/api/v1/messages", headers: { Authorization: `Bearer ${A.apiKey}` } })).status, 200);
			assert.equal((await http(port(), { host: B.host, path: "/api/v1/messages", headers: { Authorization: `Bearer ${A.apiKey}` } })).status, 401);
			assert.equal((await http(port(), { host: A.host, path: `/api/calendar/feed?key=${A.feedKey}` })).status, 200);
			const feed = await http(port(), { host: B.host, path: `/api/calendar/feed?key=${A.feedKey}` });
			assert.equal(feed.status, 401);
			assertNoTrace(feed, A, "feed on B");
			assert.equal(typeof A.mcpKey, "string", `MCP key could not be created: ${JSON.stringify(A.mcpKey)}`);
			const mcp = (host) => http(port(), { method: "POST", host, path: "/mcp", headers: { Authorization: `Bearer ${A.mcpKey}`, Accept: "application/json, text/event-stream" }, body: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
			assert.equal((await mcp(A.host)).status, 200);
			assert.equal((await mcp(B.host)).status, 401);
		});

		test("app password over JMAP (basic as A's address, basic as B's colliding address, bearer)", async () => {
			assert.equal((await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, A.appPassword) })).status, 200);
			for (const headers of [basic(`admin@${A.domain}`, A.appPassword), basic(`admin@${B.domain}`, A.appPassword), basic("admin", A.appPassword), { Authorization: `Bearer ${A.appPassword}` }]) {
				const res = await http(port(), { host: B.host, path: "/.well-known/jmap", headers });
				assert.equal(res.status, 401, `JMAP on B with ${JSON.stringify(headers)} -> ${res.status}`);
				assertNoTrace(res, A, "jmap on B");
			}
		});

		test("app password over CalDAV/CardDAV", async () => {
			const propfind = (host, user, secret) => http(port(), { method: "PROPFIND", host, path: "/dav/", headers: { ...basic(user, secret), Depth: "0", "X-Forwarded-Proto": "https", "Content-Type": "application/xml" }, body: '<?xml version="1.0"?><propfind xmlns="DAV:"><prop><current-user-principal/></prop></propfind>' });
			const own = await propfind(A.host, `admin@${A.domain}`, A.appPassword);
			assert.ok(own.status === 207 || own.status === 200, `DAV on A should work: ${own.status} ${own.text.slice(0, 200)}`);
			for (const [user, secret] of [[`admin@${A.domain}`, A.appPassword], [`admin@${B.domain}`, A.appPassword], ["admin", A.appPassword]]) {
				const res = await propfind(B.host, user, secret);
				assert.equal(res.status, 401, `DAV on B as ${user} with A's app password -> ${res.status} ${res.text.slice(0, 200)}`);
				assertNoTrace(res, A, "dav on B");
			}
		});

		test("account password: A's address and password on B's login, device login and step-up", async () => {
			const login = await http(port(), { method: "POST", host: B.host, path: "/api/auth/login", body: { email: `admin@${A.domain}`, password: "Collide-Pass-123" } });
			const unknown = await http(port(), { method: "POST", host: B.host, path: "/api/auth/login", body: { email: "nobody@nowhere.test", password: "Collide-Pass-123" } });
			assert.equal(login.status, 401);
			assert.equal(login.text, unknown.text);
			const device = await http(port(), { method: "POST", host: B.host, path: "/api/auth/device", body: { email: `admin@${A.domain}`, password: "Collide-Pass-123", deviceName: "probe" } });
			assert.equal(device.status, 401);
		});

		test("public drive share link of A on B's host", async () => {
			const own = await http(port(), { host: A.host, path: `/api/drive/public/${A.driveLinkToken}?content=1` });
			assert.equal(own.status, 200);
			assert.equal(own.text, A.fileBytes.toString());
			const crossed = await http(port(), { host: B.host, path: `/api/drive/public/${A.driveLinkToken}?content=1` });
			const unknown = await http(port(), { host: B.host, path: "/api/drive/public/doesnotexist0000000000000000000000?content=1" });
			assert.equal(crossed.status, 404);
			assert.equal(crossed.text, unknown.text);
			const meta = await http(port(), { host: B.host, path: `/api/drive/public/${A.driveLinkToken}` });
			assertNoTrace(meta, A, "share metadata on B");
		});

		test("setup token of a tenant still waiting for setup does not open another tenant's host", async () => {
			const token = world.cli(["setup-link", "gamma", "--host", "c.test"]).match(/__mailflare_setup=([A-Za-z0-9_-]+)/)[1];
			const own = await openSetup(port(), "c.test", token);
			assert.equal(own.status, 303, "the setup link works on its own host");
			const unknown = await http(port(), { host: "nowhere.test", path: "/" });
			for (const host of [A.host, B.host]) {
				const res = await openSetup(port(), host, token);
				assert.ok(!res.headers["set-cookie"]?.some((line) => line.includes(token)), `setup cookie set on ${host}`);
				assert.notEqual(res.headers.location, "/setup", `${host} redirected to setup`);
			}
			// A pending tenant answers exactly like an unknown host, whatever setup cookie is presented.
			for (const headers of [{}, { Cookie: `__mailflare_setup=${A.setupToken}` }, { Cookie: "__mailflare_setup=wrong" }]) {
				const res = await http(port(), { host: "c.test", path: "/api/setup/status", headers });
				assert.equal(res.status, 404);
				assert.equal(res.text, unknown.text);
			}
			// A's (already consumed) setup token on its own host and on B.
			for (const host of [A.host, B.host]) {
				const res = await openSetup(port(), host, A.setupToken);
				assert.ok(!res.headers["set-cookie"]?.some((line) => line.includes(A.setupToken)));
			}
		});
	});

	describe("object id crossing: A's credentials on A's host cannot reach B's objects", () => {
		test("messages, raw source, threads, attachments zip, metadata", async () => {
			for (const message of B.messages) {
				for (const path of [`/api/messages/${message.id}`, `/api/messages/${message.id}/original`, `/api/messages/${message.id}/thread`, `/api/messages/${message.id}/attachments.zip`, `/api/messages/${message.id}/metadata`, `/api/messages/${message.id}/authentication`]) {
					const res = await A.admin.get(path);
					assert.ok(res.status >= 400, `${path} answered ${res.status} on A for B's message`);
					assertNoTrace(res, B, path);
				}
			}
		});

		test("drive items, calendar event, contact and mailbox of B by id", async () => {
			const paths = [
				`/api/drive/items/${B.driveItem.id}`,
				`/api/drive/items/${B.driveItem.id}/content`,
				`/api/drive/items/${B.driveItem.id}/shares`,
				`/api/drive/public/${B.driveLinkToken}?content=1`,
				`/api/calendar/events/${B.event.event.id}`,
				`/api/mailboxes/${B.adminMailbox.id}`,
				`/api/mailboxes/${B.adminMailbox.id}/avatar`,
				`/api/accounts/${B.event.event.userId}`,
				`/api/accounts/${B.event.event.userId}/avatar`,
				`/api/auth/accounts/${B.event.event.userId}/avatar`,
				`/api/drive/owners/${B.event.event.userId}/avatar`,
				`/api/contacts?mailboxId=${B.adminMailbox.id}&address=friend@external.example`,
			];
			for (const path of paths) {
				const res = await A.admin.get(path);
				assert.ok(res.status >= 400 || !res.text.includes(B.id), `${path} answered ${res.status} on A`);
				assertNoTrace(res, B, path);
			}
		});

		test("JMAP Email/get and blob download with B's ids", async () => {
			const session = (await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, A.appPassword) })).json();
			const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
			const res = await http(port(), {
				method: "POST",
				host: A.host,
				path: "/jmap/api",
				headers: basic(`admin@${A.domain}`, A.appPassword),
				body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/get", { accountId, ids: B.messages.map((m) => m.id), properties: ["subject", "preview", "blobId"] }, "0"]] },
			});
			assert.equal(res.status, 200, res.text);
			assertNoTrace(res, B, "Email/get");
			const [, result] = res.json().methodResponses[0];
			assert.deepEqual(result.list ?? [], []);
			// B's account id as the account of the request.
			const crossed = await http(port(), {
				method: "POST",
				host: A.host,
				path: "/jmap/api",
				headers: basic(`admin@${A.domain}`, A.appPassword),
				body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/query", { accountId: B.event.event.userId }, "0"]] },
			});
			assertNoTrace(crossed, B, "Email/query with B's account");
			assert.ok(!crossed.text.includes('"ids":["msg_'), crossed.text.slice(0, 300));
			for (const message of B.messages) {
				const blob = await http(port(), { host: A.host, path: `/jmap/download/${accountId}/${message.id}/x.eml`, headers: basic(`admin@${A.domain}`, A.appPassword) });
				assertNoTrace(blob, B, "jmap download");
			}
		});
	});

	describe("object id crossing with ids that exist (attachments, blobs, public booking)", () => {
		/** Every object in `value` (deeply) whose `filename`/`name` is collide.bin. */
		const findAttachments = (value, out = []) => {
			if (Array.isArray(value)) for (const item of value) findAttachments(item, out);
			else if (value && typeof value === "object") {
				if (value.filename === "collide.bin" || value.name === "collide.bin") out.push(value);
				for (const item of Object.values(value)) findAttachments(item, out);
			}
			return out;
		};

		test("B's attachment and JMAP blob, by their real ids, from A", async () => {
			const messageB = B.messages.find((m) => m.subject === "Collide attachment");
			assert.ok(messageB, "B's attachment message was seeded");
			const detailB = await B.admin.json("GET", `/api/messages/${messageB.id}`);
			const attachmentsB = findAttachments(detailB);
			assert.ok(attachmentsB.length > 0 && attachmentsB[0].id, `no attachment id in B's message: ${JSON.stringify(detailB).slice(0, 400)}`);
			const ownB = await B.admin.get(`/api/messages/${messageB.id}/attachments/${attachmentsB[0].id}`);
			assert.match(ownB.text, /SECRET-BETA-ATT/, "control: B downloads its own attachment");
			for (const path of [`/api/messages/${messageB.id}/attachments/${attachmentsB[0].id}`, `/api/messages/${messageB.id}/attachments.zip`, `/api/drive/attachments/${attachmentsB[0].id}/content`]) {
				const res = await A.admin.get(path);
				assert.ok(res.status >= 400, `${path} -> ${res.status}`);
				assert.doesNotMatch(res.text, /SECRET-BETA/, path);
			}
			// A's attachment of the same name at B's message path.
			const messageA = A.messages.find((m) => m.subject === "Collide attachment");
			const attachmentsA = findAttachments(await A.admin.json("GET", `/api/messages/${messageA.id}`));
			const mixed = await A.admin.get(`/api/messages/${messageB.id}/attachments/${attachmentsA[0].id}`);
			assert.doesNotMatch(mixed.text, /SECRET-BETA/);

			const jmap = async (t, calls) => (await http(port(), { method: "POST", host: t.host, path: "/jmap/api", headers: basic(`admin@${t.domain}`, t.appPassword), body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: calls } })).json();
			const sessionB = (await http(port(), { host: B.host, path: "/.well-known/jmap", headers: basic(`admin@${B.domain}`, B.appPassword) })).json();
			const accountB = sessionB.primaryAccounts["urn:ietf:params:jmap:mail"];
			const emailB = (await jmap(B, [["Email/get", { accountId: accountB, ids: [messageB.id], properties: ["blobId", "attachments"] }, "0"]])).methodResponses[0][1].list[0];
			const blobIds = [emailB.blobId, ...(emailB.attachments ?? []).map((a) => a.blobId)].filter(Boolean);
			assert.ok(blobIds.length >= 2, `B's blob ids: ${JSON.stringify(emailB)}`);
			const sessionA = (await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, A.appPassword) })).json();
			const accountA = sessionA.primaryAccounts["urn:ietf:params:jmap:mail"];
			for (const blobId of blobIds) {
				const control = await http(port(), { host: B.host, path: `/jmap/download/${accountB}/${encodeURIComponent(blobId)}/x`, headers: basic(`admin@${B.domain}`, B.appPassword) });
				assert.equal(control.status, 200, `control: B downloads its blob ${blobId}`);
				for (const account of [accountA, accountB]) {
					const res = await http(port(), { host: A.host, path: `/jmap/download/${account}/${encodeURIComponent(blobId)}/x`, headers: basic(`admin@${A.domain}`, A.appPassword) });
					assert.ok(res.status >= 400, `A downloaded B's blob ${blobId} as account ${account}: ${res.status}`);
					assert.doesNotMatch(res.text, /SECRET-BETA|of beta/);
				}
			}
		});

		test("public booking pages: the colliding username 'admin' is each host's own; A's user id is unknown on B", async () => {
			const rename = await A.admin.req("PATCH", "/api/settings/profile", { body: { name: "Alpha Person", resetEmail: "reset@external.example" } });
			assert.ok(rename.status < 300, `rename A's admin: ${rename.status} ${rename.text.slice(0, 200)}`);
			const onA = await http(port(), { host: A.host, path: "/api/public/booking?username=admin" });
			const onB = await http(port(), { host: B.host, path: "/api/public/booking?username=admin" });
			assert.equal(onA.status, 200, onA.text);
			assert.equal(onA.json().name, "Alpha Person");
			assert.ok(onB.status !== 200 || onB.json().name !== "Alpha Person", `B's /api/public/booking?username=admin shows A: ${onB.text}`);
			const byId = await http(port(), { host: B.host, path: `/api/public/booking?userId=${A.event.event.userId}` });
			assert.equal(byId.status, 404, byId.text);
			for (const path of ["/c/admin", `/book/${A.event.event.userId}`]) {
				const page = await http(port(), { host: B.host, path });
				assert.doesNotMatch(page.text, /Alpha Person/, path);
			}
		});
	});

	describe("concurrency", () => {
		test("interleaved requests of A and B (HTTP and IMAP) each get only their own tenant", async () => {
			const imapLoop = async (t, rounds) => {
				const client = await imapConnect(world.server.ports.imap);
				await client.greeting();
				await client.login(`admin@${t.domain}`, t.appPassword);
				await client.cmd("SELECT INBOX");
				const wrong = [];
				for (let i = 0; i < rounds; i++) {
					const res = await client.cmd("UID FETCH 1:* (BODY.PEEK[TEXT])");
					const other = t === A ? "SECRET-BETA" : "SECRET-ALPHA";
					if (res.text.includes(other) || res.status !== "OK") wrong.push(`${t.id} round ${i}: ${res.status} ${res.detail}`);
				}
				client.end();
				return wrong;
			};
			// Make the two brandings differ, then read each one alone as the reference.
			await setBranding(A, "Alpha Burst");
			const brandings = {};
			for (const t of [A, B]) brandings[t.id] = (await http(port(), { host: t.host, path: "/api/branding" })).text;
			const checks = [];
			for (let i = 0; i < 200; i++) {
				const t = i % 2 ? B : A;
				const kind = i % 8 >> 1;
				if (kind === 0) checks.push(http(port(), { host: t.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${t.admin.token}` } }).then((res) => (res.json()?.user?.email === `admin@${t.domain}` ? null : `me on ${t.host}: ${res.status} ${res.text.slice(0, 100)}`)));
				else if (kind === 1) checks.push(http(port(), { host: t.host, path: "/api/branding" }).then((res) => (res.text === brandings[t.id] ? null : `branding on ${t.host}: ${res.text} (own: ${brandings[t.id]})`)));
				else if (kind === 2) checks.push(http(port(), { host: t.host, path: `/api/messages?mailboxId=${t.adminMailbox.id}`, headers: { Cookie: `ep_session=${t.admin.token}` } }).then((res) => (res.status === 200 && !res.text.includes(`SECRET-${(t === A ? B : A).id.toUpperCase()}`) && res.text.includes(t.adminMailbox.id) ? null : `messages on ${t.host}: ${res.status} ${res.text.slice(0, 100)}`)));
				else checks.push(http(port(), { host: t.host, path: "/.well-known/jmap", headers: basic(`admin@${t.domain}`, t.appPassword) }).then((res) => (res.json()?.username === `admin@${t.domain}` ? null : `jmap on ${t.host}: ${res.status} ${res.text.slice(0, 100)}`)));
			}
			const [httpResults, imapA, imapB] = await Promise.all([Promise.all(checks), imapLoop(A, 25), imapLoop(B, 25)]);
			assert.deepEqual([...httpResults.filter(Boolean), ...imapA, ...imapB], []);
		});
	});

	describe("host handling", () => {
		test("case, port and trailing dot reach the same tenant; nothing else selects it", async () => {
			const me = (host, headers = {}) => http(port(), { host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}`, ...headers } });
			for (const host of ["A.TEST", "a.test.", "a.test:1234", "A.Test.:80"]) assert.equal((await me(host)).status, 200, host);
			const unknown = await http(port(), { host: "nowhere.test", path: "/api/auth/me" });
			for (const host of ["user@a.test", "b.test@a.test", "a.test@b.test", "a.test..", ".a.test", "a.test,b.test", "a.test b.test", "xn--a-test", "127.0.0.1", "[::1]"]) {
				const res = await me(host);
				assert.equal(res.status, 404, `${host} -> ${res.status}`);
				assert.equal(res.text, unknown.text, host);
			}
		});

		test("forwarding headers cannot move a request to another tenant", async () => {
			for (const headers of [{ "X-Forwarded-Host": A.host }, { Forwarded: `host=${A.host}` }, { "X-Original-Host": A.host }, { "X-Host": A.host }, { "X-Forwarded-Server": A.host }]) {
				const res = await http(port(), { host: B.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${A.admin.token}`, ...headers } });
				assert.equal(res.status, 401, JSON.stringify(headers));
				const branding = await http(port(), { host: B.host, path: "/api/branding", headers });
				assert.equal(branding.json().appName, "Mailflare", `B's branding with ${JSON.stringify(headers)}`);
			}
		});

		test("absolute-form targets, duplicate Host, HTTP/1.0 without Host, keep-alive across hosts", async () => {
			const absolute = await rawHttp(port(), `GET http://${A.host}/api/auth/me HTTP/1.1\r\nHost: ${B.host}\r\nCookie: ep_session=${A.admin.token}\r\nConnection: close\r\n\r\n`);
			assert.match(absolute, /^HTTP\/1\.1 400/);
			// Node keeps the first Host; the router and the app must agree on it.
			const dupBA = await rawHttp(port(), `GET /api/auth/me HTTP/1.1\r\nHost: ${B.host}\r\nHost: ${A.host}\r\nCookie: ep_session=${A.admin.token}\r\nConnection: close\r\n\r\n`);
			assert.match(dupBA, /^HTTP\/1\.1 401/);
			const noHost = await rawHttp(port(), "GET /api/auth/me HTTP/1.0\r\n\r\n");
			assert.match(noHost, /^HTTP\/1\.1 4\d\d/);
			assert.ok(!/a\.test|b\.test|alpha|beta/.test(noHost), noHost);
			const pipelined = await rawHttp(port(), `GET /api/auth/me HTTP/1.1\r\nHost: ${A.host}\r\nCookie: ep_session=${A.admin.token}\r\n\r\nGET /api/auth/me HTTP/1.1\r\nHost: ${B.host}\r\nCookie: ep_session=${A.admin.token}\r\nConnection: close\r\n\r\n`);
			assert.deepEqual(pipelined.match(/HTTP\/1\.1 \d+/g), ["HTTP/1.1 200", "HTTP/1.1 401"]);
		});

		test("unknown hosts are indistinguishable from each other, and from a tenant waiting for setup", async () => {
			const shape = (res) => ({ status: res.status, body: res.text, headers: Object.keys(res.headers).filter((name) => name !== "date").sort() });
			const reference = shape(await http(port(), { host: "nowhere.test", path: "/" }));
			for (const host of ["other.test", "mta-sts.nowhere.test", "autoconfig.nowhere.test", "c.test", "C.TEST.", "10.0.0.1"]) {
				for (const path of ["/", "/api/auth/me", "/login", "/api/branding/icon", "/_next/image?url=%2Fapi%2Fbranding%2Ficon&w=64&q=75"]) {
					assert.deepEqual(shape(await http(port(), { host, path })), reference, `${host}${path}`);
				}
			}
		});

		test("realtime WebSocket: A's cookie on B, foreign Origin, unknown host", async () => {
			const WebSocket = require("ws");
			const open = (host, origin, token) => new Promise((resolve) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/realtime`, { headers: { Host: host, Origin: origin, Cookie: `ep_session=${token}` } });
				ws.on("open", () => { ws.close(); resolve("open"); });
				ws.on("unexpected-response", (_request, response) => resolve(response.statusCode));
				ws.on("error", () => resolve("error"));
			});
			assert.equal(await open(A.host, `http://${A.host}`, A.admin.token), "open");
			assert.equal(await open(B.host, `http://${B.host}`, A.admin.token), 401);
			assert.equal(await open(A.host, `http://${B.host}`, A.admin.token), 403);
			assert.equal(await open("nowhere.test", "http://nowhere.test", A.admin.token), "error");
			assert.equal(await open(`mta-sts.${B.domain}`, `http://${B.host}`, B.admin.token), "error");
		});

		test("realtime events of A's new mail reach A's subscriber only", async () => {
			const WebSocket = require("ws");
			const subscribe = (t) => new Promise((resolve, reject) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/realtime`, { headers: { Host: t.host, Origin: `http://${t.host}`, Cookie: `ep_session=${t.admin.token}` } });
				const messages = [];
				ws.on("message", (data) => messages.push(data.toString()));
				ws.on("open", () => resolve({ ws, messages }));
				ws.on("error", reject);
			});
			const a = await subscribe(A);
			const b = await subscribe(B);
			try {
				const raw = rawMessage({ from: "rt@sender.example", to: `admin@${A.domain}`, subject: "Realtime probe for A only" });
				assert.equal((await smtpDeliver(world.server.ports.smtp, { from: "rt@sender.example", to: `admin@${A.domain}`, raw })).end?.code, 250);
				assert.ok(await eventually(() => a.messages.some((m) => m.includes("Realtime probe for A only")), { ms: 20_000 }), "A's subscriber got its event");
				await sleep(1000);
				assert.deepEqual(b.messages.filter((m) => m.includes("Realtime probe") || m.includes(A.adminMailbox.id)), []);
			} finally {
				a.ws.close();
				b.ws.close();
			}
		});

		test("a revision ping on the realtime socket is answered in the socket's own tenant", async () => {
			// Socket events fire in the context of the connection, not of the upgrade request: the answer must still read
			// the right tenant's data (and not close with 1011 because no tenant is in context).
			const WebSocket = require("ws");
			const ask = (t) => new Promise((resolve) => {
				const ws = new WebSocket(`ws://127.0.0.1:${port()}/api/realtime`, { headers: { Host: t.host, Origin: `http://${t.host}`, Cookie: `ep_session=${t.admin.token}` } });
				const timer = setTimeout(() => { ws.terminate(); resolve({ timeout: true }); }, 10_000);
				ws.on("open", () => ws.send(JSON.stringify({ type: "ping", revision: null })));
				ws.on("message", (data) => {
					const text = data.toString();
					if (!text.includes("revision")) return;
					clearTimeout(timer);
					ws.close();
					resolve(JSON.parse(text));
				});
				ws.on("close", (code) => { clearTimeout(timer); resolve({ closed: code }); });
				ws.on("error", () => resolve({ error: true }));
			});
			for (const t of [A, B]) {
				const answer = await ask(t);
				assert.equal(answer.type, "revision", `${t.host}: ${JSON.stringify(answer)}`);
			}
		});
	});

	describe("CalDAV/CardDAV and app passwords stay inside their tenant", () => {
		const NS = 'xmlns:A="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:R="urn:ietf:params:xml:ns:carddav" xmlns:S="http://calendarserver.org/ns/"';
		const KINDS = [
			{ area: "calendars", ext: "ics", type: "text/calendar", reportNs: "C", data: "calendar-data", multiget: "calendar-multiget", query: "calendar-query", filter: '<C:filter><C:comp-filter name="VCALENDAR"><C:comp-filter name="VEVENT"/></C:comp-filter></C:filter>', seeded: (t) => `Collide event ${t.id}` },
			{ area: "addressbooks", ext: "vcf", type: "text/vcard", reportNs: "R", data: "address-data", multiget: "addressbook-multiget", query: "addressbook-query", filter: '<R:filter><R:prop-filter name="FN"/></R:filter>', seeded: (t) => `Collide contact ${t.id}` },
		];
		const userIds = new Map();
		const uid = (t) => userIds.get(t.id);
		const home = (t, kind, id = uid(t)) => `/dav/${kind.area}/${id}/default/`;
		const dav = (t, method, path, { body, headers = {}, secret = t.appPassword } = {}) =>
			http(port(), { method, host: t.host, path, body, headers: { ...basic(`admin@${t.domain}`, secret), "X-Forwarded-Proto": "https", ...headers } });
		const xml = (t, method, path, body, depth = "0") => dav(t, method, path, { body: `<?xml version="1.0"?>${body}`, headers: { Depth: depth, "Content-Type": "application/xml" } });
		const propfind = (t, path, depth = "0") => xml(t, "PROPFIND", path, `<A:propfind ${NS}><A:prop><A:resourcetype/><A:getetag/><A:sync-token/><S:getctag/></A:prop></A:propfind>`, depth);
		const query = (t, kind, path = home(t, kind)) => xml(t, "REPORT", path, `<${kind.reportNs}:${kind.query} ${NS}><A:prop><A:getetag/><${kind.reportNs}:${kind.data}/></A:prop>${kind.filter}</${kind.reportNs}:${kind.query}>`, "1");
		const multiget = (t, kind, hrefs, path = home(t, kind)) => xml(t, "REPORT", path, `<${kind.reportNs}:${kind.multiget} ${NS}><A:prop><A:getetag/><${kind.reportNs}:${kind.data}/></A:prop>${hrefs.map((href) => `<A:href>${href}</A:href>`).join("")}</${kind.reportNs}:${kind.multiget}>`, "1");
		const sync = (t, kind, token, path = home(t, kind)) => xml(t, "REPORT", path, `<A:sync-collection ${NS}><A:sync-token>${token}</A:sync-token><A:sync-level>1</A:sync-level><A:prop><A:getetag/></A:prop></A:sync-collection>`);
		const tokenIn = (res) => res.text.match(/<(?:\w+:)?sync-token>([^<]+)</)?.[1];
		const position = async (t, kind) => {
			const res = await propfind(t, home(t, kind));
			assert.equal(res.status, 207, res.text);
			const ctag = res.text.match(/getctag>([^<]+)</)?.[1];
			assert.ok(ctag && tokenIn(res), res.text);
			return { ctag, token: tokenIn(res) };
		};
		/** Resource names the collection of `t` lists to `t` itself. */
		const members = async (t, kind) => {
			const res = await propfind(t, home(t, kind), "1");
			assert.equal(res.status, 207, res.text);
			return [...res.text.matchAll(new RegExp(`${home(t, kind)}([^<]+\\.${kind.ext})<`, "g"))].map((match) => match[1]);
		};
		const item = (kind, resourceUid, marker) => (kind.area === "calendars"
			? ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//leak//EN", "BEGIN:VEVENT", `UID:${resourceUid}`, "DTSTAMP:20260101T000000Z", "DTSTART:20300101T100000Z", "DTEND:20300101T110000Z", `SUMMARY:${marker}`, "END:VEVENT", "END:VCALENDAR", ""]
			: ["BEGIN:VCARD", "VERSION:3.0", `UID:${resourceUid}`, `FN:${marker}`, `N:${marker};;;;`, `EMAIL:${resourceUid}@example.invalid`, "END:VCARD", ""]).join("\r\n");
		const put = (t, kind, path, body, headers = {}) => dav(t, "PUT", path, { body, headers: { "Content-Type": `${kind.type}; charset=utf-8`, ...headers } });
		/** Everything the tenant's own collection holds: names, etags and bodies. */
		const contents = async (t, kind) => {
			const res = await query(t, kind);
			assert.equal(res.status, 207, res.text);
			return res.text.split(/<(?:\w+:)?response>/).slice(1).sort().join("\n");
		};

		before(async () => {
			for (const t of [A, B]) userIds.set(t.id, (await t.admin.json("GET", "/api/app-passwords")).dav.userId);
			assert.ok(uid(A) && uid(B));
			assert.notEqual(uid(A), uid(B));
		});

		test("B's app password on B cannot read or change anything through A's user id", async () => {
			const nobody = "usr_doesnotexist0000000000";
			const real = new Map();
			const before = new Map();
			for (const kind of KINDS) {
				const names = await members(A, kind);
				assert.ok(names.length, `control: A has a resource in ${kind.area}`);
				real.set(kind, names[0]);
				before.set(kind, { a: await contents(A, kind), b: await contents(B, kind), ctag: (await position(A, kind)).ctag });
				assert.ok(before.get(kind).a.includes(kind.seeded(A)), `control: A reads its own ${kind.area}`);
				assert.equal((await propfind(B, home(B, kind))).status, 207, "control: B reaches its own collection");
			}
			const probe = async (label, run) => {
				const crossed = await run(uid(A));
				const unknown = await run(nobody);
				assert.equal(crossed.status, 404, `${label}: ${crossed.status} ${crossed.text.slice(0, 300)}`);
				assert.equal(crossed.status, unknown.status, label);
				assert.equal(crossed.text, unknown.text, label);
				assert.equal(crossed.headers["content-type"], unknown.headers["content-type"], label);
				assert.equal(crossed.headers.etag, unknown.headers.etag, label);
				assertNoTrace(crossed, A, label);
			};
			for (const depth of ["0", "1"]) await probe(`PROPFIND ${depth} principal`, (id) => propfind(B, `/dav/principals/${id}/`, depth));
			for (const kind of KINDS) {
				const name = real.get(kind);
				for (const depth of ["0", "1"]) {
					await probe(`PROPFIND ${depth} ${kind.area} home`, (id) => propfind(B, `/dav/${kind.area}/${id}/`, depth));
					await probe(`PROPFIND ${depth} ${kind.area}`, (id) => propfind(B, home(B, kind, id), depth));
					await probe(`PROPFIND ${depth} ${kind.area} resource`, (id) => propfind(B, home(B, kind, id) + name, depth));
				}
				await probe(`${kind.query}`, (id) => query(B, kind, home(B, kind, id)));
				await probe(`${kind.multiget}`, (id) => multiget(B, kind, [home(B, kind, id) + name], home(B, kind, id)));
				await probe(`sync-collection ${kind.area}`, (id) => sync(B, kind, "", home(B, kind, id)));
				await probe(`GET ${kind.area}`, (id) => dav(B, "GET", home(B, kind, id) + name));
				await probe(`PUT over ${kind.area}`, (id) => put(B, kind, home(B, kind, id) + name, item(kind, "intruder", "Intruder")));
				await probe(`PUT new ${kind.area}`, (id) => put(B, kind, `${home(B, kind, id)}intruder.${kind.ext}`, item(kind, "intruder", "Intruder"), { "If-None-Match": "*" }));
				await probe(`DELETE ${kind.area}`, (id) => dav(B, "DELETE", home(B, kind, id) + name));
			}
			for (const kind of KINDS) {
				assert.equal(await contents(A, kind), before.get(kind).a, `A's ${kind.area} changed`);
				assert.equal(await contents(B, kind), before.get(kind).b, `B's ${kind.area} changed`);
				assert.equal((await position(A, kind)).ctag, before.get(kind).ctag);
			}
		});

		test("listing, queries and multiget show each tenant only its own data", async () => {
			for (const [own, other] of [[B, A], [A, B]]) {
				for (const kind of KINDS) {
					const theirs = await members(other, kind);
					const mine = await members(own, kind);
					assert.ok(theirs.length && mine.length);
					const foreign = theirs.filter((name) => !mine.includes(name));
					assert.ok(foreign.length, "control: the other tenant has names this one does not");
					const listing = await propfind(own, home(own, kind), "1");
					for (const name of foreign) assert.ok(!listing.text.includes(name), `PROPFIND on ${own.id} lists ${name}`);
					assertNoTrace(listing, other, `PROPFIND ${kind.area} on ${own.id}`);
					const found = await query(own, kind);
					assert.equal(found.status, 207, found.text);
					assert.ok(found.text.includes(kind.seeded(own)), `control: ${kind.query} on ${own.id}: ${found.text.slice(0, 400)}`);
					assertNoTrace(found, other, `${kind.query} on ${own.id}`);
					const hrefs = theirs.flatMap((name) => [
						home(other, kind) + name,
						`https://${other.host}${home(other, kind)}${name}`,
						`https://${other.host}${home(own, kind)}${name}`,
					]).concat(foreign.map((name) => home(own, kind) + name));
					const got = await multiget(own, kind, hrefs);
					assert.equal(got.status, 207, got.text);
					assert.ok(!got.text.includes(kind.data) && !got.text.includes("getetag"), `${kind.multiget} on ${own.id} returned a resource: ${got.text.slice(0, 400)}`);
					assert.match(got.text, /404 Not Found/);
					assertNoTrace(got, other, `${kind.multiget} on ${own.id}`);
				}
			}
		});

		test("a sync token of A is useless on B, and a write in A does not move B's ctag or sync token", async () => {
			for (const kind of KINDS) {
				const initialA = await sync(A, kind, "");
				const initialB = await sync(B, kind, "");
				assert.equal(initialA.status, 207, initialA.text);
				assert.equal(initialB.status, 207, initialB.text);
				const tokenA = tokenIn(initialA);
				const tokenB = tokenIn(initialB);
				assert.ok(tokenA && tokenB);
				// As issued, and re-addressed to B's host and collection (so only A's epoch is left to tell them apart).
				const dressed = tokenA.replace(A.host, B.host).replace(uid(A), uid(B));
				assert.notEqual(dressed, tokenA);
				for (const token of [tokenA, dressed]) {
					const res = await sync(B, kind, token);
					assert.equal(res.status, 403, `${token} on B: ${res.status} ${res.text.slice(0, 300)}`);
					assert.match(res.text, /valid-sync-token/);
					assertNoTrace(res, A, "sync on B");
				}
				const beforeA = await position(A, kind);
				const beforeB = await position(B, kind);
				const path = `${home(A, kind)}only-alpha-sync.${kind.ext}`;
				for (const step of [() => put(A, kind, path, item(kind, "only-alpha-sync", "SECRET-ALPHA sync"), { "If-None-Match": "*" }), () => dav(A, "DELETE", path)]) {
					const res = await step();
					assert.ok(res.status === 201 || res.status === 204, `${res.status} ${res.text}`);
					assert.notEqual((await position(A, kind)).ctag, beforeA.ctag, "control: A's ctag moves");
					assert.deepEqual(await position(B, kind), beforeB);
					const changes = await sync(B, kind, tokenB);
					assert.equal(changes.status, 207, changes.text);
					assert.ok(!changes.text.includes("only-alpha-sync"), changes.text);
					assert.equal(tokenIn(changes), tokenB);
				}
			}
		});

		test("the same resource name and UID live separately in each tenant", async () => {
			for (const kind of KINDS) {
				const name = `collide.${kind.ext}`;
				for (const t of [A, B]) {
					const res = await put(t, kind, home(t, kind) + name, item(kind, "collide-uid", `Same name of ${t.id}`), { "If-None-Match": "*" });
					assert.equal(res.status, 201, `PUT on ${t.id}: ${res.status} ${res.text}`);
				}
				for (const [own, other] of [[A, B], [B, A]]) {
					const res = await dav(own, "GET", home(own, kind) + name);
					assert.equal(res.status, 200, res.text);
					assert.ok(res.text.includes(`Same name of ${own.id}`), res.text);
					assert.ok(!res.text.includes(`Same name of ${other.id}`), res.text);
				}
				const keptB = await dav(B, "GET", home(B, kind) + name);
				assert.equal((await dav(A, "DELETE", home(A, kind) + name)).status, 204);
				assert.equal((await dav(A, "GET", home(A, kind) + name)).status, 404);
				const stillB = await dav(B, "GET", home(B, kind) + name);
				assert.equal(stillB.status, 200, "deleting on A deleted on B");
				assert.equal(stillB.text, keptB.text);
				assert.equal(stillB.headers.etag, keptB.headers.etag);
				assert.equal((await dav(B, "DELETE", home(B, kind) + name)).status, 204);
			}
		});

		test("an app password revoked on A stops at once on A; B's keeps working", async () => {
			const created = await A.admin.json("POST", "/api/app-passwords", {
				name: "To be revoked",
				protocols: A.protocols,
				mailboxIds: [A.adminMailbox.id],
				stepUpToken: await A.admin.stepUp("app_password.create", "Collide-Pass-123"),
			});
			const use = (t, secret) => dav(t, "PROPFIND", "/dav/", { secret, headers: { Depth: "0" } });
			assert.equal((await use(A, created.key)).status, 207);
			// B's admin naming A's app password id revokes nothing.
			assert.equal((await B.admin.req("DELETE", `/api/app-passwords/${created.id}`)).status, 404);
			assert.equal((await use(A, created.key)).status, 207);
			await A.admin.json("DELETE", `/api/app-passwords/${created.id}`);
			assert.equal((await use(A, created.key)).status, 401);
			assert.equal((await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, created.key) })).status, 401);
			assert.equal((await use(B, B.appPassword)).status, 207);
		});

		test("the addresses shown with app passwords are the asking tenant's own APP_URL", async () => {
			// Not the request's own origin, so the answer can only come from the tenant's setting.
			const publicUrl = (t) => `https://mail.${t.host}`;
			const shown = async (t) => (await t.admin.get("/api/app-passwords")).json();
			// Settings apply when the tenant's runtime is opened again (docs/multi-tenancy.md): suspend and activate.
			const reopen = (t, args) => {
				world.cli(["config", ...args]);
				world.cli(["suspend", t.id]);
				world.cli(["activate", t.id]);
			};
			const originBecomes = async (t, expected) => assert.ok(await eventually(async () => (await shown(t))?.dav?.origin === expected), `${t.id}: origin never became ${expected}`);
			const unconfigured = new Map();
			for (const t of [A, B]) unconfigured.set(t.id, (await shown(t)).dav.origin);
			try {
				for (const t of [A, B]) reopen(t, ["set", t.id, `APP_URL=${publicUrl(t)}`]);
				for (const t of [A, B]) await originBecomes(t, publicUrl(t));
				for (const [own, other] of [[A, B], [B, A], [A, B]]) {
					const body = await shown(own);
					assert.equal(body.dav.origin, publicUrl(own));
					assert.equal(body.jmapSessionUrl, `${publicUrl(own)}/jmap/session`);
					assert.ok(!JSON.stringify(body).includes(other.host), JSON.stringify(body));
				}
			} finally {
				for (const t of [A, B]) reopen(t, ["unset", t.id, "APP_URL"]);
				for (const t of [A, B]) await originBecomes(t, unconfigured.get(t.id));
			}
		});
	});

	describe("shared process state and caches", () => {
		test("branding, JMAP session and DAV discovery are each tenant's own", async () => {
			const brandA = (await http(port(), { host: A.host, path: "/api/branding" })).json();
			const brandB = (await http(port(), { host: B.host, path: "/api/branding" })).json();
			assert.notEqual(brandA.appName, undefined);
			assert.equal(brandB.appName, "Mailflare");
			const sessionA = (await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, A.appPassword) })).json();
			const sessionB = (await http(port(), { host: B.host, path: "/.well-known/jmap", headers: basic(`admin@${B.domain}`, B.appPassword) })).json();
			assert.equal(sessionA.username, `admin@${A.domain}`);
			assert.equal(sessionB.username, `admin@${B.domain}`);
			assert.notDeepEqual(Object.keys(sessionA.accounts), Object.keys(sessionB.accounts));
			const wellKnown = await http(port(), { host: B.host, path: "/.well-known/caldav", headers: { "X-Forwarded-Proto": "https" } });
			assertNoTrace(wellKnown, A, "caldav discovery on B");
		});

		test("an admin setting of A (CalDAV/CardDAV switches) does not change B", async () => {
			const before = (await B.admin.json("GET", "/api/app-passwords")).availableProtocols;
			assert.ok(before.includes("dav"));
			await A.admin.json("PUT", "/api/admin/general", { davEnabled: false, davContactsEnabled: false });
			try {
				assert.ok(!(await A.admin.json("GET", "/api/app-passwords")).availableProtocols.includes("dav"));
				assert.ok((await B.admin.json("GET", "/api/app-passwords")).availableProtocols.includes("dav"), "B's DAV switch followed A's");
			} finally {
				await A.admin.json("PUT", "/api/admin/general", { davEnabled: true, davContactsEnabled: true });
			}
		});

		test("LEAK: the Next image optimizer serves A's branding icon on B's host (cache keyed without host)", async () => {
			await setBranding(A, "Alpha Corp");
			const iconA = await http(port(), { host: A.host, path: "/api/branding/icon" });
			const iconB = await http(port(), { host: B.host, path: "/api/branding/icon" });
			assert.notEqual(sha(iconA.body), sha(iconB.body), "precondition: the two tenants have different icons");

			// Through /_next/image both hosts must still get their own icon. The cache lives on disk
			// (.next-node/cache/images, 4 h) and survives restarts, so compare the two answers rather than MISS/HIT.
			const failures = [];
			for (const width of [32, 48, 64, 96, 128]) {
				const path = `/_next/image?url=${encodeURIComponent("/api/branding/icon")}&w=${width}&q=75`;
				const first = await http(port(), { host: A.host, path, headers: { Accept: "image/webp,*/*" } });
				const second = await http(port(), { host: B.host, path, headers: { Accept: "image/webp,*/*" } });
				if (first.status === 200 && second.status === 200 && sha(first.body) === sha(second.body)) {
					failures.push(`w=${width}: A ${first.headers["x-nextjs-cache"]} / B ${second.headers["x-nextjs-cache"]}, same ${first.body.length}-byte image on both hosts`);
				}
			}
			assert.deepEqual(failures, [], "B's host was served A's optimized icon (or the reverse)");
		});

		test("the Next image optimizer serves no app route through its host-blind cache, on any host", async () => {
			// The app renders no next/image, so nothing legitimate needs /_next/image; an answer of 200 would mean a
			// host-blind disk cache can hold tenant output again. Encoded and static sources are probed too.
			const sources = ["/api/branding/icon", "/api/branding/icon?v=1", "%2Fapi%2Fbranding%2Ficon", "/icon-96.png", "/api/auth/me"];
			const served = [];
			for (const host of [A.host, B.host]) {
				for (const source of sources) {
					const path = `/_next/image?url=${source.includes("%") ? source : encodeURIComponent(source)}&w=64&q=75`;
					const res = await http(port(), { host, path, headers: { Accept: "image/webp,*/*", Cookie: `ep_session=${(host === A.host ? A : B).admin.token}` } });
					if (res.status === 200) served.push(`${host} ${source}: 200 ${res.headers["content-type"]}`);
				}
			}
			assert.deepEqual(served, []);
		});

		test("failed logins on A do not lock out B (login rate limit)", async () => {
			for (let i = 0; i < 25; i++) {
				const res = await http(port(), { method: "POST", host: A.host, path: "/api/auth/login", body: { email: `admin@${A.domain}`, password: `wrong-${i}` } });
				if (res.status === 429) break;
			}
			const b = await http(port(), { method: "POST", host: B.host, path: "/api/auth/login", body: { email: `admin@${B.domain}`, password: "Collide-Pass-123" } });
			assert.equal(b.status, 200, `B locked out by A's failures: ${b.status} ${b.text}`);
		});
	});

	describe("inbound webhook", () => {
		const sign = (secret, to, subject) => {
			const raw = Buffer.from(rawMessage({ from: "hook@sender.example", to, subject }));
			const timestamp = String(Math.floor(Date.now() / 1000));
			const headers = "{}";
			const signature = createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`v2\n${timestamp}\nhook@sender.example\n${to}\n${headers}\n`), raw])).digest("hex");
			return { method: "POST", path: "/api/inbound", body: raw, headers: { "Content-Type": "message/rfc822", "x-mailflare-signature": signature, "x-mailflare-from": "hook@sender.example", "x-mailflare-to": to, "x-mailflare-headers": headers, "x-mailflare-timestamp": timestamp } };
		};

		test("A's signature is refused on B, fresh or replayed", async () => {
			const toB = sign(A.webhookSecret, `admin@${B.domain}`, "Signed with A, aimed at B");
			assert.equal((await http(port(), { ...toB, host: B.host })).status, 401);
			const toA = sign(A.webhookSecret, `admin@${A.domain}`, "Signed with A for A");
			assert.equal((await http(port(), { ...toA, host: A.host })).status, 200);
			assert.equal((await http(port(), { ...toA, host: B.host })).status, 401);
		});

		test("a request accepted on A's host for a recipient of B never reaches B", async () => {
			const subject = `Webhook on A for B ${Date.now()}`;
			const res = await http(port(), { ...sign(A.webhookSecret, `admin@${B.domain}`, subject), host: A.host });
			assert.ok(res.status < 500, res.text);
			await sleep(3000);
			const list = (await B.admin.json("GET", `/api/messages?mailboxId=${B.adminMailbox.id}&folder=inbox`)).messages;
			assert.ok(!list.some((m) => m.subject === subject), "A's webhook delivered into B");
		});
	});

	describe("error and metadata leaks", () => {
		test("A's admin, diagnostics and setup endpoints never name B, its domain or the data paths", async () => {
			const paths = ["/api/admin/migrations", "/api/admin/update", "/api/backups", "/api/audit-logs", "/api/activity", "/api/admin/search-index", "/api/admin/general", "/api/admin/spam-filter", "/api/admin/ai-usage", "/api/admin/agent", "/api/licenses", "/api/admin/api-keys", "/api/accounts", "/api/domains", "/api/setup/status", "/api/push/config", "/api/deliverability/settings", "/api/webhooks", "/api/import/jobs", "/api/auth/accounts", "/api/app-passwords", "/api/queues", "/api/internal/cron/daily", "/api/internal/queue/inbound", "/api/seed", "/manifest.webmanifest", "/api/does-not-exist"];
			const forbidden = [B.id, B.domain, "tenants/", "tenants\\", world.dataDir, world.dataDir.replaceAll("\\", "\\\\"), "control.sqlite"];
			for (const path of paths) {
				for (const method of ["GET", "POST"]) {
					const res = await A.admin.req(method, path, method === "POST" ? { body: {} } : {});
					const haystack = `${JSON.stringify(res.headers)}\n${res.text}`;
					for (const needle of forbidden) assert.ok(!haystack.includes(needle), `${method} ${path} mentions ${needle}: ${res.text.slice(0, 300)}`);
				}
			}
		});

		test("internal, seed, update and backup endpoints answer no 2xx without credentials, on any host", async () => {
			const probes = [["POST", "/api/seed"], ["GET", "/api/internal/cron/daily"], ["POST", "/api/internal/queue/inbound"], ["POST", "/api/admin/update"], ["POST", "/api/backups"], ["POST", "/api/backups/restore"], ["GET", "/api/backups"], ["GET", "/api/admin/migrations"], ["GET", "/api/queues"], ["GET", "/api/export/messages"]];
			for (const host of [A.host, B.host, "nowhere.test"]) {
				for (const [method, path] of probes) {
					const res = await http(port(), { method, host, path, ...(method === "POST" ? { body: {} } : {}) });
					assert.ok(res.status >= 300, `${method} ${host}${path} -> ${res.status} ${res.text.slice(0, 200)}`);
				}
			}
		});

		test("process-scoped admin routes (the shared server's update check and update) are not reachable by a tenant's primary admin", async () => {
			// With GITHUB_UPDATE_* set on the process, GET used the operator's token and told any tenant admin how the
			// shared server is set up; PATCH stored an auto-update choice for a server the tenant does not run.
			const reached = [];
			for (const path of ["/api/admin/update", "/api/admin/update/", "/api/admin//update", "/api/admin/update?x=1"]) {
				for (const method of ["GET", "POST", "PATCH"]) {
					const res = await A.admin.req(method, path, method === "GET" ? {} : { body: { autoUpdate: true, channel: "release" } });
					if (res.status !== 404 && !(res.status >= 300 && res.status < 400)) reached.push(`${method} ${path}: ${res.status} ${res.text.slice(0, 120)}`);
				}
			}
			assert.deepEqual(reached, []);
		});

		test("search and export in A never return B's mail", async () => {
			const ownExport = await A.admin.get(`/api/export/messages?mailboxId=${A.adminMailbox.id}`);
			assert.equal(ownExport.status, 200, `control: A exports its own mailbox: ${ownExport.status} ${ownExport.text.slice(0, 200)}`);
			const search = await A.admin.get(`/api/messages?q=${encodeURIComponent("SECRET-BETA")}`);
			assertNoTrace(search, B, "REST search");
			const searchOwn = await A.admin.get(`/api/messages?q=${encodeURIComponent("SECRET-ALPHA")}`);
			assert.match(searchOwn.text, /Collide subject/, "control: A finds its own mail");
			const session = (await http(port(), { host: A.host, path: "/.well-known/jmap", headers: basic(`admin@${A.domain}`, A.appPassword) })).json();
			const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
			const jmap = await http(port(), {
				method: "POST",
				host: A.host,
				path: "/jmap/api",
				headers: basic(`admin@${A.domain}`, A.appPassword),
				body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/query", { accountId, filter: { text: "SECRET-BETA" } }, "0"], ["Email/get", { accountId, "#ids": { resultOf: "0", name: "Email/query", path: "/ids" }, properties: ["subject", "preview"] }, "1"]] },
			});
			assert.equal(jmap.status, 200, jmap.text);
			assertNoTrace(jmap, B, "JMAP search");
			const jmapOwn = await http(port(), {
				method: "POST",
				host: A.host,
				path: "/jmap/api",
				headers: basic(`admin@${A.domain}`, A.appPassword),
				body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls: [["Email/query", { accountId, filter: { text: "SECRET-ALPHA-1" } }, "0"]] },
			});
			assert.match(jmapOwn.text, /"ids":\["msg_/, `control: A's JMAP text search finds its own mail: ${jmapOwn.text.slice(0, 300)}`);
			for (const path of [`/api/export/messages?mailboxId=${B.adminMailbox.id}`, `/api/export/messages?mailboxId=${A.adminMailbox.id}`]) {
				const res = await A.admin.get(path);
				assertNoTrace(res, B, path);
			}
		});

		test("loopback health endpoints with an unregistered Host reveal no tenant", async () => {
			for (const [host, path] of [["nowhere.test", "/api/setup/status"], ["nowhere.test", "/_mailflare/health"], [A.host, "/_mailflare/health"]]) {
				const res = await http(port(), { host, path });
				for (const needle of [A.id, B.id, A.domain, B.domain, "Collide"]) assert.ok(!res.text.includes(needle), `${host}${path}: ${res.text}`);
			}
		});
	});

	// Last: everything above ran; anything that touched tenant data outside a tenant shows in the server log.
	test("no tenant code ran outside a tenant context (server log)", () => {
		assert.deepEqual(contextErrors(world), []);
	});
});
