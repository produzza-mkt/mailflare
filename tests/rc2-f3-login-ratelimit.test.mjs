import assert from "node:assert/strict";
import test from "node:test";
import { loadModules } from "./rc2-outbound-fixture.mjs";

// Fork rc2, F3: the SSO link confirmation screen keeps the screen on a 429 (rate_limited) and shows the wait time of
// `Retry-After`, like it already does for a failed Turnstile check (400). The wait comes from this helper.

const m = await loadModules("f3-ratelimit", { wait: "src/lib/auth/retry-after.ts" });

test("retryAfterSeconds reads delta-seconds and dates, and refuses anything else", () => {
	assert.equal(m.wait.retryAfterSeconds("60"), 60);
	assert.equal(m.wait.retryAfterSeconds(" 900 "), 900);
	assert.equal(m.wait.retryAfterSeconds("0"), 1, "at least one second");
	assert.equal(m.wait.retryAfterSeconds(new Date(Date.now() + 30_000).toUTCString(), Date.now()) >= 29, true);
	assert.equal(m.wait.retryAfterSeconds(null), undefined);
	assert.equal(m.wait.retryAfterSeconds("soon"), undefined);
	assert.equal(m.wait.retryAfterSeconds("-5"), undefined);
});

test("the login client keeps the link screen on a 429 and shows the wait", async () => {
	const { readFileSync } = await import("node:fs");
	const source = readFileSync(new URL("../src/app/(auth)/login/login-client.tsx", import.meta.url), "utf8");
	assert.match(source, /status === 429/);
	assert.match(source, /authError\.rateLimitedWait/);
});
