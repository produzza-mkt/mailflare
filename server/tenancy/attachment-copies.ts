import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { decodeSlice, findSlice, parseSliceKey, SLICE_PREFIX, sliceKey, type SliceSearch } from "../runtime/mime-slice";

/**
 * Fork (mailflare#19): mail stored before the slice keys has every attachment twice, in the `.eml` and in
 * `attachments/`. This drops the second copy where the original gives the same bytes back, and `restoreCopies`
 * writes the copies again (an image older than the slice keys cannot read them). The tenant must be suspended:
 * nothing else may read or write the rows meanwhile.
 */
export type CopiesReport = { checked: number; replaced: number; bytes: number; kept: Record<string, number>; };

type Row = { id: string; messageId: string; filename: string; contentType: string; size: number; r2Key: string; rawKey: string | null; status: string; rawUses: number };

const PAGE = 200;

function objectPath(root: string, key: string): string {
	if (key.split("/").some((part) => part === "." || part === "..")) throw new Error(`Object key has a . or .. segment: ${key}`);
	const path = resolve(join(root, key));
	if (!path.startsWith(resolve(root) + sep)) throw new Error(`Object key escapes the blobs directory: ${key}`);
	return path;
}

/** On disk before the row points at it. A directory can be synced this way too, except on Windows. */
function syncPath(path: string): void {
	const file = openSync(path, process.platform === "win32" ? "r+" : "r");
	try { fsyncSync(file); } finally { closeSync(file); }
}

/** Each update must survive a power cut before the file it replaces goes; SQLite's default in WAL mode does not promise that. */
function openDatabase(dataDir: string, apply: boolean): Database.Database {
	const db = new Database(join(dataDir, "mailflare.sqlite"), { readonly: !apply, fileMustExist: true });
	if (apply) db.pragma("synchronous = FULL");
	return db;
}

function hasTable(db: Database.Database, table: string): boolean {
	return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
}

/** Rows in message order, so each original is read once. Pages by (message, id): the updates below do not move the cursor. */
function* attachmentRows(db: Database.Database, prefix: string): Generator<Row> {
	const page = db.prepare(`
		SELECT a.id, a.message_id AS messageId, a.filename, a.content_type AS contentType, a.size, a.r2_key AS r2Key,
			m.raw_r2_key AS rawKey, m.status, (SELECT count(*) FROM messages o WHERE o.raw_r2_key = m.raw_r2_key) AS rawUses
		FROM message_attachments a JOIN messages m ON m.id = a.message_id
		WHERE substr(a.r2_key, 1, ${prefix.length}) = ? AND (a.message_id > ? OR (a.message_id = ? AND a.id > ?))
		ORDER BY a.message_id, a.id LIMIT ${PAGE}`);
	let message = "";
	let id = "";
	for (;;) {
		const rows = page.all(prefix, message, message, id) as Row[];
		yield* rows;
		if (rows.length < PAGE) return;
		message = rows[rows.length - 1].messageId;
		id = rows[rows.length - 1].id;
	}
}

export function dropCopies(dataDir: string, options: { apply: boolean }): CopiesReport {
	const blobs = join(dataDir, "blobs");
	const db = openDatabase(dataDir, options.apply);
	const report: CopiesReport = { checked: 0, replaced: 0, bytes: 0, kept: {} };
	const keep = (reason: string) => { report.kept[reason] = (report.kept[reason] ?? 0) + 1; };
	try {
		const inDrive = hasTable(db, "drive_items") ? db.prepare("SELECT 1 FROM drive_items WHERE r2_key = ? LIMIT 1") : null;
		const update = options.apply ? db.prepare("UPDATE message_attachments SET r2_key = ? WHERE id = ? AND r2_key = ?") : null;
		let current: { key: string; raw: Buffer | null; search: SliceSearch } = { key: "", raw: null, search: {} };
		for (const row of attachmentRows(db, "attachments/")) {
			report.checked += 1;
			if (!row.rawKey) { keep("no original"); continue; }
			// A draft is edited, and JMAP rewrites what is under drafts/.
			if (row.status === "draft" || row.rawKey.startsWith("drafts/")) { keep("draft"); continue; }
			if (row.rawUses > 1) { keep("original used by another message"); continue; }
			if (inDrive?.get(row.r2Key)) { keep("saved to Drive"); continue; }
			const copyPath = objectPath(blobs, row.r2Key);
			if (!existsSync(copyPath)) { keep("copy missing"); continue; }
			if (current.key !== row.rawKey) {
				const path = objectPath(blobs, row.rawKey);
				current = { key: row.rawKey, raw: existsSync(path) ? readFileSync(path) : null, search: {} };
			}
			if (!current.raw) { keep("original missing"); continue; }
			const copy = readFileSync(copyPath);
			if (copy.length !== row.size) { keep("size differs from the database"); continue; }
			const slice = findSlice(current.raw, copy, current.search);
			const key = slice && sliceKey(row.id, slice, row.rawKey);
			if (!key || parseSliceKey(key)?.rawKey !== row.rawKey) { keep("not found byte for byte in the original"); continue; }
			if (update) {
				// The row first: a stop in between leaves an unused file, never a row without its file.
				if (update.run(key, row.id, row.r2Key).changes !== 1) { keep("changed meanwhile"); continue; }
				rmSync(copyPath, { force: true });
				rmSync(`${copyPath}.meta.json`, { force: true });
			}
			report.replaced += 1;
			report.bytes += copy.length;
		}
		return report;
	} finally {
		db.close();
	}
}

/** The way back: every slice key becomes a stored copy again. */
export function restoreCopies(dataDir: string, options: { apply: boolean }): CopiesReport {
	const blobs = join(dataDir, "blobs");
	const db = openDatabase(dataDir, options.apply);
	const report: CopiesReport = { checked: 0, replaced: 0, bytes: 0, kept: {} };
	const keep = (reason: string) => { report.kept[reason] = (report.kept[reason] ?? 0) + 1; };
	try {
		const update = options.apply ? db.prepare("UPDATE message_attachments SET r2_key = ? WHERE id = ? AND r2_key = ?") : null;
		for (const row of attachmentRows(db, SLICE_PREFIX)) {
			report.checked += 1;
			const slice = parseSliceKey(row.r2Key);
			const rawPath = slice && objectPath(blobs, slice.rawKey);
			if (!slice || !rawPath || !existsSync(rawPath) || statSync(rawPath).size < slice.offset + slice.length) { keep("original missing"); continue; }
			const encoded = Buffer.alloc(slice.length);
			const file = openSync(rawPath, "r");
			try {
				for (let at = 0; at < encoded.length; ) {
					const read = readSync(file, encoded, at, encoded.length - at, slice.offset + at);
					if (!read) break;
					at += read;
				}
			} finally {
				closeSync(file);
			}
			const content = decodeSlice(encoded, { encoding: slice.encoding, offset: 0, length: encoded.length });
			if (content.length !== slice.size) { keep("original changed"); continue; }
			if (update) {
				const key = `attachments/${row.messageId}/${row.id}/${row.filename}`;
				const path = objectPath(blobs, key);
				mkdirSync(dirname(path), { recursive: true });
				writeFileSync(`${path}.partial`, content);
				syncPath(`${path}.partial`);
				renameSync(`${path}.partial`, path);
				if (process.platform !== "win32") syncPath(dirname(path));
				writeFileSync(`${path}.meta.json`, JSON.stringify({
					httpMetadata: { contentType: row.contentType },
					customMetadata: { filename: row.filename, messageId: row.messageId },
					size: content.length,
					uploaded: new Date().toISOString(),
					etag: `${Date.now().toString(16)}-${content.length.toString(16)}`,
				}));
				update.run(key, row.id, row.r2Key);
			}
			report.replaced += 1;
			report.bytes += content.length;
		}
		return report;
	} finally {
		db.close();
	}
}
