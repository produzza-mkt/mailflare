import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { KEEP_ALIVE_TIMEOUT_MS } from "../server/runtime/http-options.ts";

test("idle connections outlast Traefik's 90 s limit, so the proxy never reuses one that Node is closing", async () => {
	assert.ok(KEEP_ALIVE_TIMEOUT_MS > 90_000);
	const source = await readFile(new URL("../server/index.ts", import.meta.url), "utf8");
	assert.match(source, /server\.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;/);
});
