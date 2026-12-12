import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// RC2 P3 (M9, B6): /api/inbound bounds how many unauthenticated bodies are held at once and
// claims the replay marker atomically. The route is bundled with its storage, intake and
// Next.js edges stubbed; signature checks, body reading and the new gate are the real code.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-rc2-inbound-limits-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

const stubs = {
	"@/lib/cloudflare": `export const getEnv = () => globalThis.__inboundEnv;`,
	"@/lib/email/intake": `export const intakeIncomingMail = async () => ({ action: "accept" });`,
	"@/lib/email/inbound-attachments": `export const inboundAttachmentLimitReasonFromRaw = async () => null;`,
	"@/lib/uploads/direct": `export const directUploadsEnabled = () => false; export const readUpload = async () => { throw new Error("unused"); };`,
	"next/server": `export const NextResponse = { json: (body, init) => new Response(JSON.stringify(body), { status: init?.status ?? 200, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } }) };`,
};

await build({
	stdin: {
		contents: [
			`export { POST } from "./src/app/api/inbound/route.ts";`,
			`export { signInboundV2 } from "./src/lib/email/intake-signature.ts";`,
		].join("\n"),
		resolveDir: root,
		sourcefile: "rc2-inbound-entry.js",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	logLevel: "silent",
	plugins: [{
		name: "stubs",
		setup(b) {
			b.onResolve({ filter: /.*/ }, (args) => (args.path in stubs ? { path: args.path, namespace: "stub" } : undefined));
			b.onLoad({ filter: /.*/, namespace: "stub" }, (args) => ({ contents: stubs[args.path], loader: "js" }));
		},
	}],
});

const { POST, signInboundV2 } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);
const SECRET = "test-secret";
const FROM = "a@example.org";
const TO = "b@example.com";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeBucket(latencyMs = 0) {
	const store = new Map();
	return {
		store,
		head: async (key) => { await sleep(latencyMs); return store.has(key) ? { key } : null; },
		put: async (key, value) => { await sleep(latencyMs); store.set(key, value); },
		delete: async () => {},
	};
}

function setEnv(bucket, extra = {}) {
	globalThis.__inboundEnv = { INBOUND_WEBHOOK_SECRET: SECRET, INBOUND_REQUIRE_SIGNED_HEADERS: "1", BUCKET: bucket, ...extra };
}

function heldRequest() {
	const state = { pulls: 0, controller: null };
	const body = new ReadableStream({ start(c) { state.controller = c; }, pull() { state.pulls += 1; } }, { highWaterMark: 0 });
	const request = new Request("http://localhost/api/inbound", {
		method: "POST",
		body,
		duplex: "half",
		headers: { "x-mailflare-signature": "00".repeat(32), "x-mailflare-from": FROM, "x-mailflare-to": TO },
	});
	return { state, request };
}

async function signedRequest(raw, timestamp = String(Math.floor(Date.now() / 1000))) {
	const bytes = new TextEncoder().encode(raw);
	const signature = await signInboundV2(SECRET, bytes.buffer, FROM, TO, "{}", timestamp);
	return new Request("http://localhost/api/inbound", {
		method: "POST",
		body: bytes,
		headers: {
			"x-mailflare-signature": signature,
			"x-mailflare-from": FROM,
			"x-mailflare-to": TO,
			"x-mailflare-headers": "{}",
			"x-mailflare-timestamp": timestamp,
		},
	});
}

test("M9: unauthenticated bodies above the limit get 429 and their body is never read", async () => {
	process.env.INBOUND_MAX_UNAUTH_BODIES = "2";
	setEnv(makeBucket());
	const held = [heldRequest(), heldRequest()];
	const pending = held.map((h) => POST(h.request));
	await sleep(50);
	assert.deepEqual(held.map((h) => h.state.pulls > 0), [true, true]);
	const extra = heldRequest();
	const outcome = POST(extra.request);
	const response = await Promise.race([outcome, sleep(300).then(() => null)]);
	if (!response) { extra.state.controller.close(); await outcome; }
	assert.ok(response, "the request over the limit was parked reading its body instead of being refused");
	assert.equal(response.status, 429);
	assert.ok(response.headers.get("retry-after"));
	assert.equal(extra.state.pulls, 0, "the refused request's body must not be pulled");
	for (const h of held) h.state.controller.close();
	const settled = await Promise.all(pending);
	assert.deepEqual(settled.map((r) => r.status), [401, 401]);
});

test("M9: slots are returned after verification, so a later request is accepted", async () => {
	process.env.INBOUND_MAX_UNAUTH_BODIES = "1";
	setEnv(makeBucket());
	for (let index = 0; index < 3; index += 1) {
		const h = heldRequest();
		const pending = POST(h.request);
		await sleep(10);
		h.state.controller.close();
		assert.equal((await pending).status, 401, `request ${index} reaches the signature check`);
	}
});

test("M9: a declared size above the cap is refused with 413 before reading", async () => {
	process.env.INBOUND_MAX_UNAUTH_BODIES = "4";
	setEnv(makeBucket());
	const h = heldRequest();
	const request = new Request(h.request.url, { method: "POST", body: "x", headers: new Headers({ ...Object.fromEntries(h.request.headers), "content-length": String(26 * 1024 * 1024) }) });
	assert.equal((await POST(request)).status, 413);
});

test("B6: two simultaneous deliveries of the same signature, only one passes", async () => {
	process.env.INBOUND_MAX_UNAUTH_BODIES = "8";
	const bucket = makeBucket(20);
	setEnv(bucket);
	const timestamp = String(Math.floor(Date.now() / 1000));
	const [a, b] = await Promise.all([signedRequest("Subject: x\r\n\r\nbody", timestamp), signedRequest("Subject: x\r\n\r\nbody", timestamp)]);
	const statuses = (await Promise.all([POST(a), POST(b)])).map((r) => r.status).sort();
	assert.deepEqual(statuses, [200, 409]);
	assert.equal([...bucket.store.keys()].filter((k) => k.startsWith("relay-seen/")).length, 1);
});

test("B6: a repeat after the first finished is still refused", async () => {
	setEnv(makeBucket());
	const timestamp = String(Math.floor(Date.now() / 1000));
	assert.equal((await POST(await signedRequest("Subject: y\r\n\r\nbody", timestamp))).status, 200);
	assert.equal((await POST(await signedRequest("Subject: y\r\n\r\nbody", timestamp))).status, 409);
});

test("B6: replay markers expire through the raw sweeper (no schema needed)", async () => {
	const { readFileSync } = await import("node:fs");
	const sweeper = readFileSync(join(root, "src/lib/email/raw-sweeper.ts"), "utf8");
	assert.match(sweeper, /prefix: "relay-seen\/", maxAgeMs: 2 \* INBOUND_SIGNATURE_MAX_AGE_SECONDS/);
});
