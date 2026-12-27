// The realtime WebSocket of the built self-hosted server with multi-tenancy off. Next closes upgrade sockets whose path
// matches a route once it has served a request, and src/app/api/[...path] matches /api/realtime (server/index.ts).
// Opt-in and black-box like tests/tenant-leak-*.test.mjs, which cover the same socket with multi-tenancy on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { bootServer, http, login, PASSWORD, root, skipReason, sleep } from "./helpers/tenant-leak-world.mjs";

const WebSocket = createRequire(`${root}/package.json`)("ws");

test("the realtime socket opens and stays open after the server has answered HTTP requests", { skip: skipReason, timeout: 120_000 }, async (t) => {
	const base = mkdtempSync(join(tmpdir(), "mailflare-realtime-"));
	mkdirSync(join(base, "data"));
	const server = await bootServer({ dataDir: join(base, "data"), tenancy: false });
	t.after(async () => {
		await server.stop();
		rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});
	const port = server.ports.http;
	const host = `127.0.0.1:${port}`;
	const registered = await http(port, { method: "POST", host, path: "/api/auth/register", body: { domain: "a.test", skipDns: true, username: "admin", password: PASSWORD, resetEmail: "reset@external.example", enableSending: false, name: "Admin" } });
	assert.equal(registered.status, 200, registered.text);
	const { token } = await login(port, host, "admin@a.test", PASSWORD);

	const ws = new WebSocket(`ws://${host}/api/realtime`, { headers: { Origin: `http://${host}`, Cookie: `ep_session=${token}` } });
	const answers = [];
	ws.on("message", (data) => answers.push(JSON.parse(data.toString()).type));
	await new Promise((resolve, reject) => { ws.on("open", resolve); ws.on("error", reject); });
	await sleep(1000);
	assert.equal(ws.readyState, WebSocket.OPEN);
	ws.send(JSON.stringify({ type: "ping", revision: null }));
	await sleep(1000);
	assert.deepEqual(answers, ["revision"]);
	ws.close();
});
