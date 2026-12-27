import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dir = mkdtempSync(join(tmpdir(), "mailflare-realtime-"));
after(() => rmSync(dir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { RealtimeHubRegistry } from "./server/runtime/realtime.ts";
			export { parseRevisionPing } from "./src/lib/realtime/ping-utils.ts";
		`,
		resolveDir: root,
	},
	outfile: join(dir, "r.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	external: ["ws"],
});
const { RealtimeHubRegistry, parseRevisionPing } = await import(pathToFileURL(join(dir, "r.mjs")).href);

test("a socket error event is handled, not thrown", () => {
	const hub = new RealtimeHubRegistry();
	const socket = Object.assign(new EventEmitter(), { terminate() { this.terminated = true; } });
	hub.attach("user-1", socket, "session-1");
	assert.doesNotThrow(() => socket.emit("error", new Error("Invalid WebSocket frame")));
	assert.equal(socket.terminated, true);
});

test("revision pings require a string revision or null for the initial ping", () => {
	assert.deepEqual(parseRevisionPing('{"type":"ping","revision":"7"}'), { type: "ping", revision: "7" });
	assert.deepEqual(parseRevisionPing('{"type":"ping","revision":null}'), { type: "ping", revision: null });
	for (const message of ["null", "[]", "{", '{"type":"ping"}', '{"type":"ping","revision":7}']) {
		assert.equal(parseRevisionPing(message), null, message);
	}
});
