import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { loadApp } from "./helpers/real-db.mjs";

// Fork (mailflare#19): an attachment of received mail is read out of the stored original, with no copy of its own.
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { app } = await loadApp("attachment-slices", `
	export * from "./server/runtime/mime-slice.ts";
	export { openFileBucket } from "./server/runtime/file-bucket.ts";
	export { dropCopies, restoreCopies } from "./server/tenancy/attachment-copies.ts";
	export { parseRawMime } from "./src/lib/email/parse.ts";
`);

const temporary = (t) => {
	const directory = mkdtempSync(join(tmpdir(), "mailflare-slices-"));
	t.after(() => rmSync(directory, { recursive: true, force: true }));
	return directory;
};
const exact = (buffer) => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
const wrap = (text, width) => text.match(new RegExp(`.{1,${width}}`, "g")).join("\r\n");
function eml(parts, { epilogue = "" } = {}) {
	return Buffer.from([
		"From: a@example.net", "To: b@example.com", "Subject: files", "Message-ID: <files@example.net>", "MIME-Version: 1.0",
		'Content-Type: multipart/mixed; boundary="edge"', "",
		"--edge", "Content-Type: text/plain", "", "Hello",
		...parts.flatMap(({ name, encoding = "base64", body, type = "application/octet-stream" }) => [
			"--edge", `Content-Type: ${type}; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, `Content-Transfer-Encoding: ${encoding}`, "", body,
		]),
		"--edge--", epilogue,
	].join("\r\n"), "latin1");
}
const base64Part = (name, content, width = 76) => ({ name, body: wrap(content.toString("base64"), width) });
// What some senders leave inside a body: every reader skips it, Buffer's own decoder does not.
const untidyPart = (name, content) => { const text = content.toString("base64"); return { name, body: wrap(`${text.slice(0, 50)}_${text.slice(50, 90)}=${text.slice(90)}`, 76) }; };

test("every base64 attachment is found byte for byte, whatever its size and line width", async () => {
	for (const width of [60, 64, 72, 76, 998]) {
		const contents = [12, 13, 14, 47, 48, 49, 1000, 65_535, 200_001].map((size) => randomBytes(size));
		const raw = eml(contents.map((content, index) => base64Part(`f${index}.bin`, content, width)));
		const parsed = await app.parseRawMime(exact(raw));
		parsed.attachments.forEach((attachment, index) => {
			const slice = app.findSlice(raw, Buffer.from(attachment.content));
			assert.ok(slice, `width ${width}, size ${contents[index].length}`);
			assert.equal(slice.size, contents[index].length);
			assert.ok(app.sliceEquals(raw, slice, contents[index]));
		});
	}
});

test("two files with the same beginning are told apart, and the same file twice is fine", () => {
	const head = randomBytes(300);
	const [first, second] = [Buffer.concat([head, randomBytes(500)]), Buffer.concat([head, randomBytes(500)])];
	const raw = eml([base64Part("a", first), base64Part("b", second), base64Part("c", first)]);
	const a = app.findSlice(raw, first);
	const b = app.findSlice(raw, second);
	assert.notEqual(a.offset, b.offset);
	assert.ok(app.sliceEquals(raw, b, second));
	assert.ok(app.findSlice(raw, first, { from: a.offset + a.length }).offset > b.offset);
	// Searching past the last match wraps around to the start.
	assert.equal(app.findSlice(raw, second, { from: raw.length - 10 }).offset, b.offset);
});

test("what the original does not hold byte for byte has no slice", () => {
	const content = randomBytes(5000);
	const changed = Buffer.from(content);
	changed[4000] ^= 1;
	const raw = eml([base64Part("a", content)]);
	assert.equal(app.findSlice(raw, changed), null);
	assert.equal(app.findSlice(raw, content.subarray(0, 4999)), null);
	assert.equal(app.findSlice(raw, Buffer.concat([content, Buffer.from("x")])), null);
	assert.equal(app.findSlice(raw, Buffer.alloc(0)), null);
	assert.equal(app.findSlice(raw, Buffer.from("Hello")), null);
});

test("hostile mail cannot buy an unbounded search", () => {
	const raw = Buffer.alloc(8_000_000, "A");
	const content = Buffer.concat([Buffer.alloc(3_000_000), Buffer.from("end")]);
	const search = {};
	assert.equal(app.findSlice(raw, content, search), null);
	// The whole message shares one allowance, however many attachments it has: at most one step over it.
	for (let index = 0; index < 500; index += 1) assert.equal(app.findSlice(raw, content, search), null);
	assert.ok(search.work <= 0 && search.work > -raw.length, String(search.work));
});

test("many small attachments and some that are not in the original do not use up the work of an ordinary message", () => {
	const contents = Array.from({ length: 60 }, () => randomBytes(2000));
	const raw = eml(contents.map((content, index) => base64Part(`f${index}`, content)));
	const search = {};
	for (const [index, content] of contents.entries()) {
		if (index % 10 === 0) assert.equal(app.findSlice(raw, randomBytes(500), search), null);
		assert.ok(app.findSlice(raw, content, search), String(index));
	}
});

test("a range is reached by arithmetic only when every line is in its place", async (t) => {
	const directory = temporary(t);
	const bucket = app.openFileBucket(directory);
	for (const size of [300, 5000, 5001, 5002]) {
		const content = randomBytes(size);
		const text = content.toString("base64");
		const bodies = [
			[wrap(text, 76), /^mime-slice\/a\/b64w76e2-/],
			[wrap(text, 61).replaceAll("\r\n", "\n"), /^mime-slice\/a\/b64w61e1-/],
			[text, new RegExp(`^mime-slice/a/b64w${text.length}e1-`)],
			// Same total length as an even body, with one line longer and another shorter.
			[`${text.slice(0, 77)}\r\n${text.slice(77, 152)}\r\n${wrap(text.slice(152), 76)}`, /^mime-slice\/a\/b64-/],
			[wrap(`${text.slice(0, 100)}_${text.slice(100)}`, 76), /^mime-slice\/a\/b64-/],
			// Same length as a body with padding, but the padding is replaced by junk in the middle.
			...(text.endsWith("=") ? [[wrap(`${text.slice(0, 100)}${"=".repeat(text.length - text.replace(/=+$/, "").length)}${text.slice(100).replace(/=+$/, "")}`, 76), /^mime-slice\/a\/b64-/]] : []),
		];
		for (const [index, [body, expected]] of bodies.entries()) {
			const raw = eml([{ name: "a", body }]);
			await bucket.put("inbound/x.eml", raw);
			const key = bucket.sliceKeyFor("a", "inbound/x.eml", exact(raw), exact(content));
			assert.match(key, expected, `size ${size}, body ${index}`);
			for (let offset = 0; offset < size; offset += 7) {
				const read = Buffer.from(await (await bucket.get(key, { range: { offset, length: 90 } })).arrayBuffer());
				assert.ok(read.equals(content.subarray(offset, offset + 90)), `size ${size}, body ${index}, offset ${offset}`);
			}
		}
	}
});

test("slice keys survive the round trip and refuse anything else", () => {
	const slice = { encoding: "b64", offset: 10, length: 20, size: 15 };
	const key = app.sliceKey("att_1", slice, "inbound/2026/x.eml");
	assert.deepEqual(app.parseSliceKey(key), { id: "att_1", ...slice, rawKey: "inbound/2026/x.eml" });
	assert.equal(app.sliceKey("att_1", slice, "k".repeat(500)), null);
	for (const bad of ["attachments/m/a/f", "mime-slice/a/b64-1-2/k", "mime-slice/a/zip-1-2-3/k", `mime-slice/b/b64-1-2-3/${key}`]) assert.equal(app.parseSliceKey(bad), null);
});

test("the bucket serves a slice like an object: whole, streamed, by range, and only while the original is there", async (t) => {
	const directory = temporary(t);
	const bucket = app.openFileBucket(directory);
	const content = randomBytes(300_000);
	const raw = eml([base64Part("a.bin", content)]);
	await bucket.put("inbound/x.eml", raw);
	const key = bucket.sliceKeyFor("att_1", "inbound/x.eml", exact(raw), exact(content));
	assert.ok(app.isSliceKey(key));

	const object = await bucket.get(key);
	assert.equal(object.size, content.length);
	assert.equal(object.httpMetadata.contentType, undefined);
	assert.ok(Buffer.from(await object.arrayBuffer()).equals(content));
	assert.ok(Buffer.from(await new Response((await bucket.get(key)).body).arrayBuffer()).equals(content));
	assert.equal((await bucket.head(key)).size, content.length);
	const ranges = [[{ offset: 0, length: 10 }, 0, 10], [{ offset: 70_001, length: 100_003 }, 70_001, 170_004], [{ suffix: 65_557 }, 300_000 - 65_557, 300_000], [{ offset: 299_999, length: 50 }, 299_999, 300_000], [{ offset: 5 }, 5, 300_000]];
	for (const [range, from, to] of ranges) {
		assert.ok(Buffer.from(await (await bucket.get(key, { range })).arrayBuffer()).equals(content.subarray(from, to)), JSON.stringify(range));
		assert.ok(Buffer.from(await new Response((await bucket.get(key, { range })).body).arrayBuffer()).equals(content.subarray(from, to)), JSON.stringify(range));
	}
	// A download given up midway closes the file: on Windows an open file could not be deleted below.
	await (await bucket.get(key)).body.cancel();

	await assert.rejects(bucket.put(key, "x"), /slice key/);
	assert.equal(await bucket.get("mime-slice/a/b64-0-4-3/../../secret"), null);
	await bucket.delete([key]);
	assert.ok(await bucket.head("inbound/x.eml"), "deleting an attachment never deletes the original");

	truncateSync(join(directory, "inbound/x.eml"), 100_000);
	await assert.rejects((await bucket.get(key)).arrayBuffer(), /ends before/);
	await bucket.delete("inbound/x.eml");
	assert.equal(await bucket.get(key), null);
	assert.equal(await bucket.head(key), null);
});

/** A tenant directory with a real database: received mail, a draft, an attachment in Drive and one that differs. */
async function tenant(t) {
	const directory = temporary(t);
	mkdirSync(join(directory, "blobs"));
	const database = new app.SqliteDatabase(join(directory, "mailflare.sqlite"));
	await app.applyMigrations(database, join(root, "drizzle", "migrations"));
	const bucket = app.openFileBucket(join(directory, "blobs"));
	const files = { good: randomBytes(90_000), second: randomBytes(4000), drive: randomBytes(3000), draft: randomBytes(3000), differs: randomBytes(3000), alone: randomBytes(3000) };
	const db = database.db;
	db.exec("INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u', 'u@example.com', 'x', 'U', 'admin', 1)");
	const message = db.prepare("INSERT INTO messages (id, user_id, direction, from_addr, to_addr, status, raw_r2_key, created_at) VALUES (?, 'u', 'inbound', 'a@example.net', 'b@example.com', ?, ?, 1)");
	const attachment = db.prepare("INSERT INTO message_attachments (id, message_id, filename, content_type, size, r2_key, disposition, created_at) VALUES (?, ?, 'f.bin', 'application/pdf', ?, ?, 'attachment', 1)");
	const add = async (id, status, rawKey, names) => {
		message.run(id, status, rawKey);
		if (rawKey) await bucket.put(rawKey, eml(names.map((name) => (name === "second" ? untidyPart : base64Part)(name, files[name]))));
		for (const name of names) {
			const key = `attachments/${id}/${name}/f.bin`;
			const bytes = name === "differs" ? randomBytes(3000) : files[name];
			await bucket.put(key, bytes, { httpMetadata: { contentType: "application/pdf" } });
			attachment.run(name, id, bytes.length, key);
		}
	};
	await add("m1", "received", "inbound/1.eml", ["good", "second", "drive", "differs"]);
	await add("m2", "draft", "imports/2.eml", ["draft"]);
	await add("m3", "sent", null, ["alone"]);
	db.exec("INSERT INTO drive_items (id, owner_id, kind, name, r2_key, size, created_at, updated_at) VALUES ('d', 'u', 'file', 'f', 'attachments/m1/drive/f.bin', 3000, 1, 1)");
	db.pragma("wal_checkpoint(TRUNCATE)");
	db.close();
	return { directory, files };
}
const keysOf = (directory) => {
	const db = new Database(join(directory, "mailflare.sqlite"), { readonly: true });
	try { return Object.fromEntries(db.prepare("SELECT id, r2_key FROM message_attachments").all().map((row) => [row.id, row.r2_key])); } finally { db.close(); }
};

test("the clean-up drops only copies the original gives back, counts by default, and can be undone", async (t) => {
	const { directory, files } = await tenant(t);
	const before = keysOf(directory);
	const expected = { checked: 6, replaced: 2, bytes: 94_000, kept: { "saved to Drive": 1, "not found byte for byte in the original": 1, draft: 1, "no original": 1 } };
	assert.deepEqual(app.dropCopies(directory, { apply: false }), expected);
	assert.deepEqual(keysOf(directory), before, "the default changes nothing");

	assert.deepEqual(app.dropCopies(directory, { apply: true }), expected);
	const after = keysOf(directory);
	const bucket = app.openFileBucket(join(directory, "blobs"));
	for (const id of ["good", "second"]) {
		assert.ok(app.isSliceKey(after[id]));
		assert.ok(Buffer.from(await (await bucket.get(after[id])).arrayBuffer()).equals(files[id]));
		assert.equal(existsSync(join(directory, "blobs", before[id])), false);
		assert.equal(existsSync(join(directory, "blobs", `${before[id]}.meta.json`)), false);
	}
	for (const id of ["drive", "differs", "draft", "alone"]) {
		assert.equal(after[id], before[id]);
		assert.ok(existsSync(join(directory, "blobs", before[id])));
	}
	assert.equal(app.dropCopies(directory, { apply: true }).replaced, 0, "running again finds nothing to do");

	assert.equal(app.restoreCopies(directory, { apply: false }).replaced, 2);
	assert.equal(app.restoreCopies(directory, { apply: true }).replaced, 2);
	assert.deepEqual(keysOf(directory), before);
	for (const id of ["good", "second"]) {
		const object = await bucket.get(before[id]);
		assert.equal(object.httpMetadata.contentType, "application/pdf");
		assert.ok(Buffer.from(await object.arrayBuffer()).equals(files[id]));
	}
});
