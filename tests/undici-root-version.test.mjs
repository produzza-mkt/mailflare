import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8")).packages;

// The AI SDK is bundled into dist/server.mjs and the Next chunks, and loads undici by name from there. That finds the
// copy at the root of node_modules, never the one nested under @ai-sdk/provider-utils, so the root one must be the fixed one.
test("the undici at the root of node_modules is the fixed one, and ships in production", () => {
	const root = lock["node_modules/undici"];
	const [major, minor, patch] = root.version.split(".").map(Number);
	assert.equal(major, 7);
	assert.ok(minor > 30 || (minor === 30 && patch >= 5), root.version);
	assert.ok(!root.dev, "a dev-only undici would be pruned from the image");
	assert.equal(lock["node_modules/@ai-sdk/provider-utils/node_modules/undici"], undefined);
});
