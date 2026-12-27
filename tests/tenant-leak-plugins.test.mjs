// Cross-tenant tests of our own plugins against the built server with multi-tenancy on: the import API
// (packages/plugin-app-import-api) and the Authentik offboarding (packages/plugin-app-authentik). Each tenant has its
// own Authentik (a stand-in on loopback), while the issuer and the person's identity are the same in both, on purpose.
//
// Opt-in like the other tenant-leak suites. The offboarding job runs on the server's own schedule, a minute after boot.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { bootWorld, contextErrors, eventually, http, PASSWORD, rawMessage, skipReason } from "./helpers/tenant-leak-world.mjs";

const ISSUER = "https://auth.example.com/application/o/mailflare";
const SUBJECT = "same-person-in-both";

/** An Authentik that knows one linked person; it records the tokens it was asked with. */
async function startAuthentik() {
	const state = { active: true, tokens: new Set() };
	const server = createServer((request, response) => {
		state.tokens.add(request.headers.authorization);
		response.writeHead(200, { "Content-Type": "application/json" });
		response.end(JSON.stringify({ pagination: { next: 0, count: 1 }, results: [{ uid: SUBJECT, is_active: state.active, groups_obj: [] }] }));
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}`, stop: () => { server.closeAllConnections(); server.close(); } });
}

describe("tenant leak: import API and Authentik plugins", { skip: skipReason, timeout: 300_000 }, () => {
	let world;
	const idp = {};
	const imported = {};

	const call = (host, key, method, path, body, headers = {}) => http(world.port, { method, host, path: `/api/migration/v1/${path}`, body, headers: { Authorization: `Bearer ${key}`, ...headers } });

	before(async () => {
		idp.a = await startAuthentik();
		idp.b = await startAuthentik();
		// Off before the job's first round, so that round already has something to do in A and nothing in B.
		idp.a.active = false;
		world = await bootWorld({
			loopbackPorts: [idp.a, idp.b].map((one) => Number(new URL(one.url).port)),
			configure: (cli) => {
				for (const [key, id] of [["a", "alpha"], ["b", "beta"]]) {
					cli(["config", "set", id, "MAILFLARE_IMPORT_API=1", `COWORKINC_OIDC_ISSUER=${ISSUER}`, `COWORKINC_OIDC_CLIENT_ID=client-${id}`, `COWORKINC_OIDC_CLIENT_SECRET=secret-${id}`, `AUTHENTIK_URL=${idp[key].url}`, `AUTHENTIK_API_TOKEN=token-${id}`]);
				}
			},
		});
		for (const key of ["a", "b"]) {
			const t = world[key];
			const issued = await t.admin.json("POST", "/api/import-credentials", { name: "Collide import", scopes: ["accounts", "mail", "reconcile"], stepUpToken: await t.admin.stepUp("admin.import_credential", PASSWORD) });
			const secret = issued.secret ?? issued.key;
			assert.match(String(secret), /^mfi_/, `no secret in ${Object.keys(issued)}`);
			imported[key] = { secret, credentialId: issued.credential.id };
		}
	}, { timeout: 240_000 });
	after(async () => {
		await world?.stop();
		idp.a?.stop();
		idp.b?.stop();
	});

	test("the same person is imported into both tenants, each into its own", async () => {
		for (const key of ["a", "b"]) {
			const t = world[key];
			const res = await call(t.host, imported[key].secret, "POST", "accounts", { email: `ana@${t.domain}`, name: `Ana ${t.id}`, sourceKey: "ana", oidcSubject: SUBJECT });
			assert.equal(res.status, 201, res.text);
			assert.equal(res.json().oidcBound, true);
			Object.assign(imported[key], res.json());
		}
		for (const [key, other] of [["a", "b"], ["b", "a"]]) {
			const listing = await call(world[key].host, imported[key].secret, "GET", "directory");
			assert.equal(listing.status, 200);
			assert.ok(listing.text.includes(`ana@${world[key].domain}`));
			for (const needle of [world[other].domain, imported[other].userId, imported[other].mailboxId]) assert.ok(!listing.text.includes(needle), `directory of ${key} names ${needle}`);
		}
	});

	test("an import credential is unknown on the other tenant's host", async () => {
		for (const [key, other] of [["a", "b"], ["b", "a"]]) {
			const crossed = await call(world[other].host, imported[key].secret, "GET", "whoami");
			const unknown = await call(world[other].host, `mfi_${"0".repeat(64)}`, "GET", "whoami");
			assert.equal(crossed.status, 401);
			assert.equal(crossed.text, unknown.text);
		}
	});

	test("the other tenant's mailbox and domain cannot be written to; the same source key is each tenant's own", async () => {
		const put = (key, mailboxId) => call(world[key].host, imported[key].secret, "POST", `messages?mailboxId=${mailboxId}&sourceKey=m1`, rawMessage({ from: "old@external.example", to: `ana@${world[key].domain}`, subject: `Imported ${world[key].id}` }), { "Content-Type": "message/rfc822" });
		assert.equal((await put("a", imported.b.mailboxId)).status, 404);
		assert.equal((await call(world.a.host, imported.a.secret, "POST", "accounts", { email: `intruso@${world.b.domain}`, sourceKey: "x" })).status, 404);
		assert.notEqual((await call(world.a.host, imported.a.secret, "POST", "domains", { hostname: world.b.domain })).status, 201);
		const own = [await put("a", imported.a.mailboxId), await put("b", imported.b.mailboxId)];
		assert.deepEqual(own.map((res) => [res.status, res.json()?.created]), [[201, true], [201, true]], own.map((res) => res.text).join(" "));
	});

	test("Authentik: the person deactivated in A's directory is suspended in A only, and each directory gets its own token", async () => {
		const disabled = async (key) => {
			const listing = await call(world[key].host, imported[key].secret, "GET", "directory");
			return listing.json().users.find((user) => user.id === imported[key].userId).disabled;
		};
		assert.ok(await eventually(() => disabled("a"), { ms: 130_000, every: 1000 }), "A's person was never suspended");
		assert.ok(await eventually(() => idp.b.tokens.size > 0, { ms: 15_000 }), "B's directory was never read");
		assert.equal(await disabled("b"), false);
		assert.deepEqual([...idp.a.tokens], ["Bearer token-alpha"]);
		assert.deepEqual([...idp.b.tokens], ["Bearer token-beta"]);
	});

	test("no tenant code ran outside a tenant context (server log)", () => {
		assert.deepEqual(contextErrors(world), []);
	});
});
