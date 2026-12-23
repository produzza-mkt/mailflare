// Each tenant sends through its own Resend account: black-box against the built server, with one fake Resend API per
// tenant. The process also carries a RESEND_API_KEY, the operator's, which no tenant may ever send with.
//
// Run: node --test tests/tenant-leak-resend.test.mjs   (same opt-in as the other tenant-leak suites)
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, describe, test } from "node:test";
import { bootWorld, contextErrors, eventually, rawMessage, skipReason, sleep, submissionConnect } from "./helpers/tenant-leak-world.mjs";

const KEYS = { a: "re_test_alpha_000000", b: "re_test_beta_000000", process: "re_test_process_000000" };
const fakes = {};
let world;
let A;
let B;

/** A Resend API that accepts only `key`, and keeps every request it gets: `{ url, sends, seen, close() }`. */
async function startResend(key) {
	const sends = [];
	const seen = [];
	const server = createServer((req, res) => {
		const chunks = [];
		req.on("data", (chunk) => chunks.push(chunk));
		req.on("end", () => {
			const auth = req.headers.authorization ?? "";
			seen.push({ auth, path: req.url });
			const answer = (status, body) => res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(body));
			if (auth !== `Bearer ${key}`) return answer(401, { message: "API key is invalid" });
			if (req.method === "POST" && req.url === "/emails") {
				sends.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
				return answer(200, { id: `sent-${sends.length}` });
			}
			return answer(200, { data: [] });
		});
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { url: `http://127.0.0.1:${server.address().port}`, sends, seen, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function submit(t, subject) {
	const client = await submissionConnect(world.server.ports.submission);
	try {
		await client.reply();
		await client.cmd("EHLO client.example");
		assert.equal((await client.authPlain(`admin@${t.domain}`, t.appPassword)).code, 235);
		assert.equal((await client.cmd(`MAIL FROM:<admin@${t.domain}>`)).code, 250);
		assert.equal((await client.cmd("RCPT TO:<someone@outside.example>")).code, 250);
		await client.cmd("DATA");
		return await client.data(rawMessage({ from: `admin@${t.domain}`, to: "someone@outside.example", subject }));
	} finally {
		client.end();
	}
}

describe("tenant leak: one Resend account per tenant", { skip: skipReason, timeout: 600_000 }, () => {
	before(async () => {
		fakes.a = await startResend(KEYS.a);
		fakes.b = await startResend(KEYS.b);
		world = await bootWorld({
			extraEnv: { RESEND_API_KEY: KEYS.process },
			configure: (cli) => {
				cli(["config", "set", "alpha", `RESEND_API_KEY=${KEYS.a}`, `RESEND_BASE_URL=${fakes.a.url}`]);
				cli(["config", "set", "beta", `RESEND_API_KEY=${KEYS.b}`, `RESEND_BASE_URL=${fakes.b.url}`]);
			},
		});
		A = world.a;
		B = world.b;
		for (const t of [A, B]) await t.admin.json("PUT", `/api/domains/${t.domainId}/sending`, { provider: "resend" });
	}, { timeout: 300_000 });
	after(async () => {
		await world?.stop();
		await fakes.a?.close();
		await fakes.b?.close();
	});

	test("concurrent sends of both tenants each reach only their own account, with their own key", async () => {
		const subjects = (t) => [1, 2, 3].map((i) => `Resend ${t.id} ${i}`);
		const ends = await Promise.all([A, B].flatMap((t) => subjects(t).map((subject) => submit(t, subject))));
		for (const end of ends) assert.equal(end.code, 250, end.text);
		for (const [t, fake] of [[A, fakes.a], [B, fakes.b]]) {
			await eventually(() => fake.sends.length >= 3, { ms: 30_000 });
			await sleep(500);
			assert.deepEqual(fake.sends.map((m) => m.subject).sort(), subjects(t), `${t.id}; server log: ${world.server.log().slice(-1500)}`);
			for (const message of fake.sends) assert.match(message.from, new RegExp(`admin@${t.domain.replace(".", "\\.")}`));
		}
	});

	test("no request carried another tenant's key or the operator's", () => {
		for (const [fake, key] of [[fakes.a, KEYS.a], [fakes.b, KEYS.b]]) {
			assert.ok(fake.seen.length >= 3);
			assert.deepEqual([...new Set(fake.seen.map((r) => r.auth))], [`Bearer ${key}`]);
		}
	});

	test("no tenant code ran outside a tenant's context", () => {
		assert.deepEqual(contextErrors(world), []);
	});
});
