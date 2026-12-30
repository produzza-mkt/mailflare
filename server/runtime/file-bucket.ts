import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { findSlice, isSliceKey, parseSliceKey, readSlice, sliceKey, type SliceKey, type SliceSearch } from "./mime-slice";

/**
 * The R2 bucket API over a directory. Objects are files under `root`; the
 * HTTP and custom metadata R2 would keep ride in a `.meta.json` sidecar.
 * Covers what the app uses: get (with a byte range), put, delete, head, and multipart uploads.
 */
type StoredMeta = {
	httpMetadata?: { contentType?: string; contentDisposition?: string; cacheControl?: string };
	customMetadata?: Record<string, string>;
	size: number;
	uploaded: string;
	etag: string;
};

/** `join` resolves `.` and `..`, which would let a key built from user input reach another key under the root. */
function assertPlainKey(key: string) {
	if (key.split("/").some((part) => part === "." || part === "..")) throw new Error("Object key has a . or .. segment");
}

/** Reads only the requested bytes; fewer come back when the file ends first. */
async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
	const file = await open(path);
	try {
		const buffer = Buffer.alloc(Math.max(length, 0));
		let filled = 0;
		while (filled < buffer.length) {
			const { bytesRead } = await file.read(buffer, filled, buffer.length - filled, offset + filled);
			if (!bytesRead) break;
			filled += bytesRead;
		}
		return buffer.subarray(0, filled);
	} finally {
		await file.close();
	}
}

function assertInside(root: string, path: string) {
	const full = resolve(path);
	if (full !== root && !full.startsWith(root + sep)) throw new Error("Object key escapes the bucket root");
	return full;
}

class FileObject {
	constructor(
		readonly key: string,
		private readonly path: string,
		private readonly meta: StoredMeta,
		private readonly range?: { offset: number; length: number },
	) {}

	get size() {
		return this.meta.size;
	}
	get etag() {
		return this.meta.etag;
	}
	get httpEtag() {
		return `"${this.meta.etag}"`;
	}
	get uploaded() {
		return new Date(this.meta.uploaded);
	}
	get httpMetadata() {
		return this.meta.httpMetadata ?? {};
	}
	get customMetadata() {
		return this.meta.customMetadata ?? {};
	}
	get version() {
		return this.meta.etag;
	}
	get body(): ReadableStream<Uint8Array> {
		const options = this.range ? { start: this.range.offset, end: this.range.offset + this.range.length - 1 } : undefined;
		return Readable.toWeb(createReadStream(this.path, options)) as ReadableStream<Uint8Array>;
	}
	get bodyUsed() {
		return false;
	}
	async arrayBuffer(): Promise<ArrayBuffer> {
		const slice = this.range ? await readRange(this.path, this.range.offset, this.range.length) : await readFile(this.path);
		return slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
	}
	async text(): Promise<string> {
		return Buffer.from(await this.arrayBuffer()).toString("utf8");
	}
	async json<T>(): Promise<T> {
		return JSON.parse(await this.text()) as T;
	}
	async blob(): Promise<Blob> {
		return new Blob([await this.arrayBuffer()], { type: this.meta.httpMetadata?.contentType });
	}
	writeHttpMetadata(headers: Headers) {
		if (this.meta.httpMetadata?.contentType) headers.set("Content-Type", this.meta.httpMetadata.contentType);
		if (this.meta.httpMetadata?.contentDisposition) headers.set("Content-Disposition", this.meta.httpMetadata.contentDisposition);
		if (this.meta.httpMetadata?.cacheControl) headers.set("Cache-Control", this.meta.httpMetadata.cacheControl);
	}
}

/** An attachment read out of the stored original (mime-slice.ts). It has no metadata of its own beyond the size. */
class SliceObject extends FileObject {
	constructor(
		key: string,
		private readonly rawPath: string,
		meta: StoredMeta,
		private readonly slice: SliceKey,
		private readonly part?: { offset: number; length: number },
	) {
		super(key, rawPath, meta, part);
	}

	private read() {
		return readSlice(this.rawPath, this.slice, this.part?.offset, this.part?.length);
	}
	override get body(): ReadableStream<Uint8Array> {
		return Readable.toWeb(Readable.from(this.read(), { objectMode: false })) as ReadableStream<Uint8Array>;
	}
	override async arrayBuffer(): Promise<ArrayBuffer> {
		const bytes = new Uint8Array(Math.max(this.part?.length ?? this.slice.size, 0));
		let at = 0;
		for await (const chunk of this.read()) {
			bytes.set(chunk, at);
			at += chunk.length;
		}
		return bytes.buffer;
	}
}

export class FileBucket {
	private readonly root: string;

	constructor(root: string) {
		this.root = resolve(root);
	}

	private pathFor(key: string) {
		assertPlainKey(key);
		if (isSliceKey(key)) throw new Error("A slice key is not a stored object");
		return assertInside(this.root, join(this.root, key));
	}

	private async readMeta(key: string): Promise<StoredMeta | null> {
		try {
			return JSON.parse(await readFile(`${this.pathFor(key)}.meta.json`, "utf8")) as StoredMeta;
		} catch {
			try {
				const info = await stat(this.pathFor(key));
				return { size: info.size, uploaded: info.mtime.toISOString(), etag: String(info.mtimeMs) };
			} catch {
				return null;
			}
		}
	}

	/**
	 * Fork (mailflare#19): a key that reads `content` out of the original stored at `rawKey`, or null when it is not
	 * there byte for byte. Buckets without this method get the attachment stored as a copy. `raw` is the original's
	 * bytes; `search` is one object shared by all the attachments of a message (it limits their work together).
	 */
	sliceKeyFor(id: string, rawKey: string, raw: ArrayBuffer, content: ArrayBuffer, search: SliceSearch = {}): string | null {
		const slice = findSlice(Buffer.from(raw), Buffer.from(content), search);
		const key = slice && sliceKey(id, slice, rawKey);
		// What cannot be read back is never handed out.
		return key && parseSliceKey(key)?.rawKey === rawKey ? key : null;
	}

	private async sliceMeta(key: string): Promise<{ slice: SliceKey; meta: StoredMeta } | null> {
		const slice = parseSliceKey(key);
		const raw = slice && (await this.readMeta(slice.rawKey));
		if (!slice || !raw) return null;
		return { slice, meta: { size: slice.size, uploaded: raw.uploaded, etag: `${raw.etag}-${slice.offset}-${slice.length}` } };
	}

	async get(key: string, options?: { range?: { offset?: number; length?: number; suffix?: number } }) {
		const sliced = isSliceKey(key) ? await this.sliceMeta(key) : null;
		const meta = isSliceKey(key) ? sliced?.meta : await this.readMeta(key);
		if (!meta) return null;
		let range: { offset: number; length: number } | undefined;
		if (options?.range) {
			const offset = options.range.suffix != null ? Math.max(meta.size - options.range.suffix, 0) : options.range.offset ?? 0;
			const length = Math.min(options.range.length ?? meta.size - offset, meta.size - offset);
			range = { offset, length };
		}
		if (sliced) return new SliceObject(key, this.pathFor(sliced.slice.rawKey), sliced.meta, sliced.slice, range);
		return new FileObject(key, this.pathFor(key), meta, range);
	}

	async head(key: string) {
		if (isSliceKey(key)) return this.get(key);
		const meta = await this.readMeta(key);
		return meta ? new FileObject(key, this.pathFor(key), meta) : null;
	}

	async put(
		key: string,
		value: ArrayBuffer | ArrayBufferView | string | ReadableStream | Blob | null,
		options?: { httpMetadata?: StoredMeta["httpMetadata"] | Headers; customMetadata?: Record<string, string> },
	) {
		const path = this.pathFor(key);
		await mkdir(dirname(path), { recursive: true });
		let buffer: Buffer | null = null;
		if (value === null) buffer = Buffer.alloc(0);
		else if (typeof value === "string") buffer = Buffer.from(value);
		else if (value instanceof ArrayBuffer) buffer = Buffer.from(value);
		else if (ArrayBuffer.isView(value)) buffer = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
		else if (value instanceof Blob) buffer = Buffer.from(await value.arrayBuffer());
		// Written to a side file first, so a write that fails midway (a broken stream, a full disk) leaves the old
		// object as it was: a redelivered message writes its original again, and its attachments live only there.
		const directory = join(this.root, ".multipart");
		await mkdir(directory, { recursive: true });
		const staged = join(directory, `put-${randomUUID()}`);
		try {
			if (buffer) await writeFile(staged, buffer);
			else await pipeline(Readable.fromWeb(value as never), createWriteStream(staged));
		} catch (error) {
			await rm(staged, { force: true });
			throw error;
		}
		const size = buffer ? buffer.byteLength : (await stat(staged)).size;
		const httpMetadata =
			options?.httpMetadata instanceof Headers
				? { contentType: options.httpMetadata.get("content-type") ?? undefined }
				: options?.httpMetadata;
		const meta: StoredMeta = {
			httpMetadata,
			customMetadata: options?.customMetadata,
			size,
			uploaded: new Date().toISOString(),
			etag: `${Date.now().toString(16)}-${size.toString(16)}`,
		};
		try {
			await rename(staged, path);
		} catch (error) {
			await rm(staged, { force: true });
			throw error;
		}
		await writeFile(`${path}.meta.json`, JSON.stringify(meta));
		return new FileObject(key, path, meta);
	}

	private multipartDirectory(uploadId: string) {
		if (!/^[\w-]+$/.test(uploadId)) throw new Error("Invalid multipart upload id");
		return join(this.root, ".multipart", uploadId);
	}

	async createMultipartUpload(key: string, options?: { httpMetadata?: StoredMeta["httpMetadata"] }) {
		const uploadId = randomUUID();
		await mkdir(this.multipartDirectory(uploadId), { recursive: true });
		await writeFile(join(this.multipartDirectory(uploadId), "meta.json"), JSON.stringify(options?.httpMetadata ?? {}));
		return this.resumeMultipartUpload(key, uploadId);
	}

	resumeMultipartUpload(key: string, uploadId: string) {
		const directory = this.multipartDirectory(uploadId);
		const partPath = (partNumber: number) => join(directory, `part-${partNumber}`);
		return {
			key,
			uploadId,
			uploadPart: async (partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) => {
				if (!Number.isInteger(partNumber) || partNumber < 1) throw new Error("Invalid part number");
				const source = value instanceof ReadableStream ? Readable.fromWeb(value as never) : Readable.from(Buffer.from(value instanceof Blob ? await value.arrayBuffer() : typeof value === "string" ? value : value instanceof ArrayBuffer ? value : (value as ArrayBufferView).buffer));
				await pipeline(source, createWriteStream(partPath(partNumber)));
				const { size } = await stat(partPath(partNumber));
				return { partNumber, etag: `${partNumber}-${size.toString(16)}` };
			},
			abort: async () => { await rm(directory, { recursive: true, force: true }); },
			complete: async (parts: { partNumber: number; etag: string }[]) => {
				const path = this.pathFor(key);
				await mkdir(dirname(path), { recursive: true });
				const out = createWriteStream(path);
				try {
					for (const part of [...parts].sort((a, b) => a.partNumber - b.partNumber)) await pipeline(createReadStream(partPath(part.partNumber)), out, { end: false });
				} finally { out.end(); }
				await new Promise<void>((done) => out.once("close", () => done()));
				const httpMetadata = JSON.parse(await readFile(join(directory, "meta.json"), "utf8")) as StoredMeta["httpMetadata"];
				const { size } = await stat(path);
				const meta: StoredMeta = { httpMetadata, size, uploaded: new Date().toISOString(), etag: `${Date.now().toString(16)}-${size.toString(16)}` };
				await writeFile(`${path}.meta.json`, JSON.stringify(meta));
				await rm(directory, { recursive: true, force: true });
				return new FileObject(key, path, meta);
			},
		};
	}

	async delete(keys: string | string[]) {
		for (const key of Array.isArray(keys) ? keys : [keys]) {
			// The bytes belong to the original, which goes with its message.
			if (isSliceKey(key)) continue;
			const path = this.pathFor(key);
			await rm(path, { force: true });
			await rm(`${path}.meta.json`, { force: true });
		}
	}

	/** Lists objects under a prefix in key order; the cursor is the last key returned. */
	async list(options: { prefix?: string; cursor?: string; limit?: number } = {}) {
		const prefix = options.prefix ?? "";
		const limit = Math.min(options.limit ?? 1000, 1000);
		const keys: string[] = [];
		const walk = async (directory: string, relative: string): Promise<void> => {
			let entries;
			try {
				entries = await readdir(directory, { withFileTypes: true });
			} catch {
				return;
			}
			for (const entry of entries) {
				const key = relative ? `${relative}/${entry.name}` : entry.name;
				if (entry.isDirectory()) {
					// A folder whose keys all sort before the cursor was returned by an earlier page.
					const folder = `${key}/`;
					if (options.cursor && options.cursor > folder && !options.cursor.startsWith(folder)) continue;
					await walk(join(directory, entry.name), key);
				}
				else if (!entry.name.endsWith(".meta.json") && key.startsWith(prefix)) keys.push(key);
			}
		};
		// Every match lives under the folder part of the prefix, so start there. Unusual prefixes walk from the root.
		const folders = prefix.split("/").slice(0, -1);
		const base = folders.every((part) => part && part !== "." && part !== "..") ? folders.join("/") : "";
		await walk(join(this.root, base), base);
		keys.sort();
		const after = options.cursor ? keys.filter((key) => key > options.cursor!) : keys;
		const page = after.slice(0, limit);
		const objects: { key: string; size: number; uploaded: Date }[] = [];
		for (const key of page) {
			const meta = await this.readMeta(key);
			if (meta) objects.push({ key, size: meta.size, uploaded: new Date(meta.uploaded) });
		}
		const truncated = after.length > limit;
		return { objects, truncated, cursor: truncated ? page[page.length - 1] : undefined };
	}
}

export function openFileBucket(root: string): R2Bucket {
	return new FileBucket(root) as unknown as R2Bucket;
}
