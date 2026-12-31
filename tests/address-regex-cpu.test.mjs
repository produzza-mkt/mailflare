import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import nodemailer from "nodemailer";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-address-cpu-"));
after(() => rmSync(directory, { recursive: true, force: true }));

// Only the database and the routing decision are replaced; intake and the loop-guard marker are the real ones.
const mocks = {
	"@/lib/apps/mail-app": "export const EMAIL_APP_OFF_REASON = 'off'; export async function isEmailAppOn() { return true; }",
	"@/lib/email/incoming": "export async function resolveIncomingMail() { return null; }",
	"@/lib/email/inbound-attachments": "export async function inboundAttachmentLimitReasonFromRaw() { return null; }",
	"@/lib/email/routing": "export async function resolveInboundAddress() { return null; } export async function recordRuleMatch() {}",
	"@/lib/license/service": "export async function getLicenseEntitlements() { return { canForwardEmail: false }; }",
	"@/db": `export function getDb() { const q = { select: () => q, from: () => q, where: () => q, limit: async () => [{ id: "d" }] }; return q; }`,
	"./smtp-auth": "export async function verifySmtpAuthentication() { return undefined; }",
};
async function load(entry, name) {
	await build({
		entryPoints: [join(root, entry)],
		outfile: join(directory, name),
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		packages: "external",
		logLevel: "silent",
		plugins: [{
			name: "mocks",
			setup(builder) {
				builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
				builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
			},
		}],
	});
	return import(pathToFileURL(join(directory, name)).href);
}
const { startSmtpListener } = await load("server/runtime/smtp.ts", "smtp.mjs");
const { parseEmailAddressParts } = await load("src/lib/email/address.ts", "address.mjs");
const { encodeAddress } = await load("src/plugins/sdk/mime.ts", "mime.mjs");
const { Mailer } = await load("server/runtime/mailer.ts", "mailer.mjs");

const SPACES = " ".repeat(60_000);
// The old patterns needed seconds for these; a linear one needs a few milliseconds.
const BUDGET_MS = 1_000;

test("a From header full of spaces does not stall the SMTP listener", async (t) => {
	t.mock.method(console, "log", () => {});
	const stored = [];
	const env = { CF_TOKEN: "test-secret", BUCKET: { put: async (key) => { stored.push(key); } }, INBOUND_QUEUE: { send: async () => {} } };
	const server = startSmtpListener(env, {}, { port: 0, host: "127.0.0.1", maxSize: 1e6, hostname: "mx.test", tls: null });
	t.after(() => server.close());
	if (!server.server.listening) await once(server.server, "listening");
	const transport = nodemailer.createTransport({ host: "127.0.0.1", port: server.server.address().port, secure: false, ignoreTLS: true });
	const start = performance.now();
	await transport.sendMail({ envelope: { from: "a@ext.test", to: ["me@one.test"] }, raw: `From: a${SPACES}b\r\nSubject: hi\r\n\r\nbody\r\n` });
	const elapsed = performance.now() - start;
	assert.equal(stored.length, 1);
	assert.ok(elapsed < BUDGET_MS, `took ${Math.round(elapsed)} ms`);
});

test("address parsing and encoding stay fast on long runs of spaces", () => {
	const hostile = [`a${SPACES}b`, `a${SPACES}<`, `"a"${SPACES}b`, `"${SPACES}`, `a <b>${SPACES}x`, "<".repeat(60_000), "a <".repeat(20_000)];
	for (const [name, run] of Object.entries({ parseEmailAddressParts, encodeAddress })) {
		hostile.forEach((value, index) => {
			const start = performance.now();
			run(value);
			const elapsed = performance.now() - start;
			assert.ok(elapsed < BUDGET_MS, `${name}, case ${index}: ${Math.round(elapsed)} ms`);
		});
	}
});

test("the linear versions give the same result as the patterns they replaced", () => {
	const oldParse = (value) => {
		const trimmed = value.trim();
		const match = trimmed.match(/^(?:"((?:[^"\\]|\\.)*)"|([^<"]+))?\s*<([^>]+)>$/);
		if (!match) return { name: null, address: trimmed };
		return { name: (match[1]?.replace(/\\(.)/g, "$1") ?? match[2] ?? "").trim() || null, address: match[3].trim() };
	};
	const oldEncodeMatch = (value) => value.match(/^\s*(.*?)\s*<([^<>]+)>\s*$/);
	let seed = 7;
	const next = (limit) => (seed = (seed * 48271) % 2147483647) % limit;
	const alphabet = ["a", "b@c.d", " ", "  ", "<", ">", '"', "\\", "\n", "\r", "\t", "\u2028", "é", ","];
	let matched = 0;
	for (let round = 0; round < 60_000; round += 1) {
		let value = Array.from({ length: next(9) }, () => alphabet[next(alphabet.length)]).join("");
		if (round % 2) value += "<a@b.c>";
		assert.deepEqual(parseEmailAddressParts(value), oldParse(value), JSON.stringify(value));
		const match = oldEncodeMatch(value);
		const encoded = encodeAddress(value);
		if (!match) assert.equal(encoded, value.replace(/[\r\n]+/g, "").trim(), JSON.stringify(value));
		else {
			matched += 1;
			assert.ok(encoded.endsWith(`<${match[2]}>`), JSON.stringify(value));
			const name = match[1].replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
			if (!name) assert.equal(encoded, `<${match[2]}>`);
			else if (/^[\x20-\x7e]*$/.test(name)) assert.equal(encoded, `"${name.replace(/(["\\])/g, "\\$1")}" <${match[2]}>`, JSON.stringify(value));
		}
	}
	assert.ok(matched > 5_000);
});

test("a sender name with a backslash and a quote cannot change the sender", async () => {
	const mailer = new Mailer({ kind: "smtp", url: "smtp://127.0.0.1:1" });
	mailer.transporter = nodemailer.createTransport({ streamTransport: true, buffer: true });
	const sent = [];
	const original = mailer.transporter.sendMail.bind(mailer.transporter);
	mailer.transporter.sendMail = async (message) => { const info = await original(message); sent.push(info); return info; };
	for (const name of ["Ana \\", 'Boss\\" <boss@corp.test>, "x', 'Maya "MJ" Chen']) {
		const { messageId } = await mailer.send({ from: { name, email: "ana@corp.test" }, to: "z@ext.test", subject: "x", text: "y" });
		assert.equal(sent.at(-1).envelope.from, "ana@corp.test", name);
		assert.match(messageId, /@corp\.test>$/);
	}
});
