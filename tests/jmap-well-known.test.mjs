import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// /.well-known/jmap answers every method a client may send to the URL it was given, always as JSON.
const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.jmapEnv}",
	"@/lib/api/key-auth": `
		export async function authenticateApiRequest(env, request){ return request.headers.get("Authorization") === "Bearer good" ? { userId: "u1", email: "u1@example.com", user: { id: "u1", email: "u1@example.com", role: "user" }, scopes: ["jmap"], mailboxIds: null, keyId: "k" } : null }
		export function hasScope(scopes, scope){ return scopes.includes(scope) }
		export async function authenticateApiKeyValue(){ return null }`,
};
const { app, newDatabase } = await loadApp("jmap-well-known", `
	export * as wellKnown from "./src/app/.well-known/jmap/route.ts";
	export { handleJmapRequest } from "./src/lib/jmap/handler.ts";
	export { jmapSessionUrl } from "./src/lib/jmap/session.ts";
`, { mocks });

const URL_ = "https://mail.example.com/.well-known/jmap";
const echo = JSON.stringify({ using: ["urn:ietf:params:jmap:core"], methodCalls: [["Core/echo", { hello: true }, "c0"]] });
async function setup(t, vars = {}) {
	const { env } = await newDatabase(t);
	globalThis.jmapEnv = { ...env, ...vars };
}

test("OPTIONS answers the CORS preflight instead of a framework 405", async (t) => {
	await setup(t);
	const response = await app.wellKnown.OPTIONS(new Request(URL_, { method: "OPTIONS" }));
	assert.equal(response.status, 204);
	assert.match(response.headers.get("Access-Control-Allow-Methods"), /POST/);
});

test("GET without credentials redirects to the session, with them serves the session in place", async (t) => {
	await setup(t);
	const redirect = await app.wellKnown.GET(new Request(URL_));
	assert.equal(redirect.status, 301);
	assert.equal(redirect.headers.get("Location"), "https://mail.example.com/jmap/session");
	const session = await app.wellKnown.GET(new Request(URL_, { headers: { Authorization: "Bearer good" } }));
	assert.equal(session.status, 200);
	assert.equal((await session.json()).apiUrl, "https://mail.example.com/jmap/api");
});

test("POST with credentials is served as an API request, not a 405", async (t) => {
	await setup(t);
	const response = await app.wellKnown.POST(new Request(URL_, { method: "POST", body: echo, headers: { Authorization: "Bearer good", "Content-Type": "application/json" } }));
	assert.equal(response.status, 200);
	assert.deepEqual((await response.json()).methodResponses, [["Core/echo", { hello: true }, "c0"]]);
});

test("POST without credentials is a JSON 401, never HTML", async (t) => {
	await setup(t);
	const response = await app.wellKnown.POST(new Request(URL_, { method: "POST", body: echo }));
	assert.equal(response.status, 401);
	assert.match(response.headers.get("Content-Type"), /json/);
	assert.match(response.headers.get("WWW-Authenticate"), /Basic/);
});

test("the advertised session URL prefers APP_URL over the request origin", () => {
	assert.equal(app.jmapSessionUrl({ APP_URL: " https://mail.example.org/ " }, new Request(URL_)), "https://mail.example.org/jmap/session");
	assert.equal(app.jmapSessionUrl({}, new Request(URL_)), "https://mail.example.com/jmap/session");
});

test("malformed requests and result references get their respective protocol errors", async (t) => {
	await setup(t);
	const post = (methodCalls, fields = {}) => app.wellKnown.POST(new Request(URL_, {
		method: "POST",
		headers: { Authorization: "Bearer good", "Content-Type": "application/json" },
		body: JSON.stringify({ using: ["urn:ietf:params:jmap:core"], methodCalls, ...fields }),
	}));
	assert.equal((await post([["Core/echo", [], "a"]])).status, 400);
	assert.equal((await post([], { createdIds: [] })).status, 400);
	const response = await post([
		["Core/echo", { list: [{ "a/b": "one" }, { "a/b": "two" }] }, "first"],
		["Core/echo", { "#values": { resultOf: "first", name: "Core/echo", path: "/list/*/a~1b" } }, "second"],
		["Core/echo", { "#values": { resultOf: "first", name: "Core/echo", path: "/unknown" } }, "third"],
		["Core/echo", { "#value": null }, "fourth"],
		["Email/set", { destroy: [123] }, "fifth"],
		["Email/query", { sort: "subject" }, "sixth"],
		["Mailbox/set", { create: { draft: null } }, "seventh"],
	]);
	const { methodResponses } = await response.json();
	assert.deepEqual(methodResponses[1], ["Core/echo", { values: ["one", "two"] }, "second"]);
	assert.deepEqual(methodResponses.slice(2, 6).map(([name, value]) => [name, value.type]), [
		["error", "invalidResultReference"], ["error", "invalidResultReference"],
		["error", "invalidArguments"], ["error", "invalidArguments"],
	]);
	assert.deepEqual(methodResponses[6][1].notCreated, { draft: { type: "invalidProperties" } });
});

test("the same EventSource stream observes a mailbox state change after it connects", async (t) => {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, name, password_hash, role, created_at) VALUES ('u1', 'u1@example.com', 'Email', 'x', 'user', 0);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 0);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'u1', 0);
	`);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const response = await app.handleJmapRequest(new Request("https://mail.example.com/jmap/eventsource?ping=10", {
		headers: { Authorization: "Bearer good" },
	}), env);
	assert.equal(response.status, 200);
	const reader = response.body.getReader();
	t.after(() => reader.cancel());
	const decode = new TextDecoder();
	const first = decode.decode((await reader.read()).value);
	assert.match(first, /^event: state\n/);
	sqlite.prepare("INSERT INTO jmap_changes (seq, mailbox_id, object_type, object_id, change) VALUES (41, 'mb1', 'email', 'm1', 'created')").run();
	t.mock.timers.tick(10_000);
	const changed = decode.decode((await reader.read()).value);
	assert.match(changed, /^event: state\n/);
	assert.notEqual(changed, first);
});
