import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadApp, sharedMailboxSeed } from "./helpers/real-db.mjs";

// Fork (mailflare#19): received mail keeps its attachments only inside the original, and every way of reading one
// (download, view, zip, forward, Drive, shared link, JMAP, IMAP) still gives the same bytes. Disk bucket and real schema.
const mocks = {
	"@/lib/cloudflare": "export function getEnv(){return globalThis.sliceEnv}",
	"@/lib/auth/cookies": "export async function getCurrentUser(){return globalThis.sliceUser} export async function requireSessionUser(){return {user: globalThis.sliceUser, error: null}}",
};
const { app, newDatabase } = await loadApp("attachment-without-copy", `
	export { applyPluginMigrations } from "./src/lib/plugins/migrations.ts";
	export { openFileBucket } from "./server/runtime/file-bucket.ts";
	export { processInboundMessage } from "./src/lib/email/inbound.ts";
	export { importMessagesToMailbox } from "./src/lib/import/service.ts";
	export { deleteMessageWithObjects } from "./src/lib/email/message-cleanup.ts";
	export * as attachments from "./src/lib/email/attachments.ts";
	export * as file from "./packages/plugin-app-email/src/routes/messages/[messageId]/attachments/[attachmentId]/route.ts";
	export * as zip from "./packages/plugin-app-email/src/routes/messages/[messageId]/attachments.zip/route.ts";
	export * as drive from "./packages/plugin-app-drive/src/routes/messages/[messageId]/attachments/[attachmentId]/save-to-drive/route.ts";
	export * as driveContent from "./packages/plugin-app-drive/src/routes/drive/attachments/[id]/content/route.ts";
	export { readBlob } from "./packages/plugin-app-email/src/jmap/blobs.ts";
	export { attachmentBlobId } from "./packages/plugin-app-email/src/jmap/ids.ts";
	export { appendMessage } from "./packages/plugin-app-imap/src/lib/imap/append.ts";
	export { copyMessages } from "./packages/plugin-app-imap/src/lib/imap/transfer.ts";
	export { readSection } from "./packages/plugin-app-imap/src/lib/imap/fetch.ts";
`, { mocks });

const files = { "photo.png": ["image/png", randomBytes(150_000)], "contract.pdf": ["application/pdf", randomBytes(70_001)] };
const wrap = (buffer) => buffer.toString("base64").match(/.{1,76}/g).join("\r\n");
const raw = Buffer.from([
	"From: Sender <sender@example.net>", "To: delegate@example.com", "Subject: Files", "Message-ID: <files-1@example.net>", "Date: Mon, 1 Dec 2026 10:00:00 +0000", "MIME-Version: 1.0",
	'Content-Type: multipart/mixed; boundary="edge"', "", "--edge", "Content-Type: text/plain", "", "Hello",
	...Object.entries(files).flatMap(([name, [type, content]]) => ["--edge", `Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, "Content-Transfer-Encoding: base64", "", wrap(content)]),
	"--edge--", "",
].join("\r\n"), "latin1");
const bytes = () => raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);

async function setup(t) {
	const directory = mkdtempSync(join(tmpdir(), "mailflare-no-copy-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	const { env, db, sqlite } = await newDatabase(t, sharedMailboxSeed("read_only"));
	await app.applyPluginMigrations(env.DB, "sqlite");
	env.BUCKET = app.openFileBucket(directory);
	const queue = { send: async () => {}, sendBatch: async () => {} };
	Object.assign(env, { MAILFLARE_RUNTIME: "node", OUTBOUND_QUEUE: queue, INBOUND_QUEUE: queue, AGENT_QUEUE: queue });
	globalThis.sliceEnv = env;
	globalThis.sliceUser = { id: "delegate", email: "delegate@example.com", role: "user", driveEnabled: true };
	const copies = () => (existsSync(join(directory, "attachments")) ? readdirSync(join(directory, "attachments"), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && !entry.name.endsWith(".meta.json")).length : 0);
	const rows = (messageId) => sqlite.prepare("SELECT * FROM message_attachments WHERE message_id = ? ORDER BY filename DESC").all(messageId);
	return { directory, env, db, sqlite, copies, rows };
}
async function received(t) {
	const world = await setup(t);
	await world.env.BUCKET.put("inbound/1.eml", bytes());
	await app.processInboundMessage(world.env, { rawR2Key: "inbound/1.eml", from: "sender@example.net", to: "delegate@example.com", headers: {} });
	const [message] = world.sqlite.prepare("SELECT * FROM messages").all();
	assert.ok(message, "the message was stored");
	const attachments = world.rows(message.id);
	assert.deepEqual(attachments.map((row) => row.filename), Object.keys(files));
	return { ...world, message, attachments };
}
const auth = () => ({ user: globalThis.sliceUser, userId: "delegate", mailboxIds: null, scopes: ["read", "send", "full"] });
const bytesOf = async (value) => Buffer.from(await new Response(value).arrayBuffer());
const same = (actual, name) => assert.ok(Buffer.from(actual).equals(files[name][1]), `${name}: same bytes`);
const params = (row) => ({ params: Promise.resolve({ messageId: row.message_id, attachmentId: row.id, id: row.id }) });
const request = (query = "", init) => new Request(`http://localhost/x${query}`, init);

test("received mail stores no copy; download, view and zip give the same files", async (t) => {
	const { copies, attachments, message } = await received(t);
	assert.equal(copies(), 0);
	for (const row of attachments) {
		assert.match(row.r2_key, /^mime-slice\//);
		assert.equal(row.size, files[row.filename][1].length);
		for (const query of ["?download=1&acknowledge=1", "?preview=1&acknowledge=1"]) {
			const response = await app.file.GET(request(query), params(row));
			assert.equal(response.status, 200);
			assert.equal(response.headers.get("content-length"), String(row.size));
			same(await response.arrayBuffer(), row.filename);
		}
	}
	const zip = await app.zip.GET(request("?acknowledge=1"), { params: Promise.resolve({ messageId: message.id }) });
	assert.equal(zip.status, 200);
	const archive = Buffer.from(await zip.arrayBuffer());
	// Files that are already compressed are stored as they are.
	for (const name of Object.keys(files)) assert.ok(archive.includes(files[name][1]), `${name} in the zip`);
});

test("forwarding gives the draft files of its own", async (t) => {
	const { env, sqlite, copies, rows, message } = await received(t);
	sqlite.exec("INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, private_draft, created_at) VALUES ('fwd', 'delegate', 'mb-delegate', 'outbound', 'a', 'b', 'draft', 1, 1)");
	await app.attachments.copyMessageAttachments(env, message.id, "fwd");
	assert.equal(copies(), 2);
	await app.deleteMessageWithObjects(env, app.getDb(env), message.id, message.raw_r2_key);
	for (const row of rows("fwd")) assert.match(row.r2_key, /^attachments\/fwd\//);
	for (const content of await app.attachments.loadMessageAttachmentContents(env, "fwd")) same(content.content, content.filename);
});

test("saving to Drive writes a real file that outlives the message", async (t) => {
	const { env, sqlite, copies, rows, attachments, message } = await received(t);
	const [photo, contract] = attachments;
	const view = await app.driveContent.GET(request(), params(contract));
	assert.equal(view.status, 200);
	same(await view.arrayBuffer(), "contract.pdf");

	const save = () => app.drive.POST(request("", { method: "POST", headers: { "Sec-Fetch-Site": "same-origin" } }), params(photo));
	const first = await save();
	assert.equal(first.status, 200);
	assert.equal((await (await save()).json()).alreadySaved, true);
	assert.equal((await (await app.drive.GET(request(), params(photo))).json()).saved, true);
	assert.equal(copies(), 1);
	const [item] = sqlite.prepare("SELECT * FROM drive_items").all();
	assert.equal(rows(message.id)[0].r2_key, item.r2_key);
	same(await (await app.file.GET(request("?download=1&acknowledge=1"), params(photo))).arrayBuffer(), "photo.png");

	await app.deleteMessageWithObjects(env, app.getDb(env), message.id, message.raw_r2_key);
	assert.equal(await env.BUCKET.head(message.raw_r2_key), null);
	same(await (await env.BUCKET.get(item.r2_key)).arrayBuffer(), "photo.png");
});

test("two saves to Drive at once never remove each other's file, and a job that runs again keeps the original", async (t) => {
	const { env, sqlite, rows, attachments, message } = await received(t);
	const [photo] = attachments;
	const keys = await Promise.all([1, 2, 3].map(() => app.attachments.ensureAttachmentObject(env, { id: photo.id, messageId: message.id, filename: photo.filename, contentType: photo.content_type, r2Key: photo.r2_key })));
	assert.deepEqual([...new Set(keys)], [rows(message.id)[0].r2_key]);
	same(await (await env.BUCKET.get(keys[0])).arrayBuffer(), "photo.png");

	// The address is gone when the queue delivers the same mail again.
	const again = (rawR2Key) => app.processInboundMessage(env, { rawR2Key, from: "sender@example.net", to: "nobody@example.com", headers: {} });
	await again(message.raw_r2_key);
	assert.ok(await env.BUCKET.head(message.raw_r2_key));
	await env.BUCKET.put("inbound/unused.eml", bytes());
	await again("inbound/unused.eml");
	assert.equal(await env.BUCKET.head("inbound/unused.eml"), null);
	sqlite.prepare("DELETE FROM message_attachments WHERE id = ?").run(photo.id);
	assert.equal(await app.attachments.ensureAttachmentObject(env, { id: photo.id, messageId: message.id, filename: photo.filename, contentType: photo.content_type, r2Key: photo.r2_key }), null);
});

test("JMAP and IMAP give the same files", async (t) => {
	const { env, db, attachments, message } = await received(t);
	const jmap = { env, db, auth: auth(), accountId: "delegate", origin: "http://localhost", createdIds: {} };
	for (const [index, row] of attachments.entries()) {
		const blob = await app.readBlob(jmap, app.attachmentBlobId(row.id));
		assert.equal(blob.size, row.size);
		same(await bytesOf(blob.body), row.filename);
		const part = await app.readSection(env, message.id, { part: String(index + 2), kind: "all" });
		assert.equal(Buffer.from(part.data).toString("latin1").replace(/\s/g, ""), files[row.filename][1].toString("base64"));
	}
});

test("a message a mail client stores has no copy, its IMAP copy stands on its own, and a draft keeps its files", async (t) => {
	const { env, sqlite, copies, rows } = await setup(t);
	const identity = { userId: "delegate", email: "delegate@example.com", auth: auth() };
	const place = (key) => ({ mailboxId: "mb-delegate", key, ownerUserId: "delegate" });
	const input = () => ({ raw: Buffer.from(raw), flags: { seen: true, flagged: false, answered: false, forwarded: false, deleted: false, draft: false, keywords: [] }, internalDate: null });
	await app.appendMessage(env, identity, place("sent"), input());
	assert.equal(copies(), 0);
	const [sent] = sqlite.prepare("SELECT * FROM messages").all();
	for (const row of rows(sent.id)) same(await (await env.BUCKET.get(row.r2_key)).arrayBuffer(), row.filename);

	const [source] = await app.getDb(env).query.messages.findMany();
	const made = await app.copyMessages(env, identity, [source], place("archive"));
	await app.deleteMessageWithObjects(env, app.getDb(env), sent.id, sent.raw_r2_key);
	for (const row of rows(made.get(sent.id))) same(await (await env.BUCKET.get(row.r2_key)).arrayBuffer(), row.filename);

	const before = copies();
	const own = Buffer.from(raw.toString("latin1").replace("Sender <sender@example.net>", "delegate@example.com"), "latin1");
	await app.appendMessage(env, identity, place("drafts"), { ...input(), raw: own });
	assert.equal(copies(), before + 2);
});

test("an import stores no copy, except for a draft; a bucket without slices keeps storing copies", async (t) => {
	const { env, sqlite, copies, rows } = await setup(t);
	const run = async (section, id) => {
		const own = Buffer.from(raw.toString("latin1").replace("files-1@", `${id}@`), "latin1");
		const result = await app.importMessagesToMailbox(env, { userId: "delegate", mailboxId: "mb-delegate", destination: { type: "system", section }, messages: [{ filename: "a.eml", raw: own.buffer.slice(own.byteOffset, own.byteOffset + own.byteLength) }] });
		assert.deepEqual([result.imported, result.errors], [1, []]);
		const row = sqlite.prepare("SELECT id FROM messages WHERE provider_message_id LIKE ?").get(`%${id}@%`);
		for (const attachment of rows(row.id)) same(await (await env.BUCKET.get(attachment.r2_key)).arrayBuffer(), attachment.filename);
	};
	await run("inbox", "one");
	assert.equal(copies(), 0);
	await run("drafts", "two");
	assert.equal(copies(), 2);
	const disk = env.BUCKET;
	env.BUCKET = Object.fromEntries(["get", "put", "head", "delete", "list"].map((name) => [name, disk[name].bind(disk)]));
	await run("inbox", "three");
	assert.equal(copies(), 4);
});
