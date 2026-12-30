import { open } from "node:fs/promises";

/**
 * Fork (mailflare#19): an attachment of a message whose original is stored is not stored a second time. Its
 * `r2_key` is a slice key: where the part's body sits inside the `.eml`, how it is encoded and its decoded size.
 * `FileBucket.get`/`head` read a slice key as if it were an object, so every reader (web, zip, IMAP, JMAP, forward)
 * works unchanged. The original is found from the key alone; the id only keeps the column unique per row.
 *
 *   mime-slice/<attachment id>/<b64|raw>-<offset>-<encoded length>-<decoded size>/<key of the original>
 *
 * `b64w<width>e<1|2>` is base64 proven, when the key was made, to have lines of exactly that width with that many
 * line-end bytes, so a range is read from its own place instead of decoding from the start.
 */
export const SLICE_PREFIX = "mime-slice/";
/** The narrowest `r2_key` column (src/db/schema/kits.ts). */
const MAX_KEY_LENGTH = 512;
const CHUNK_BYTES = 64 * 1024;
/** Equal beginnings to try per attachment before giving up and storing the copy. */
const MAX_CANDIDATES = 32;
/**
 * The search runs in the process that serves every tenant, so one message gets a fixed amount of work for all its
 * attachments together: this many times its own size, in decoded bytes. Once spent, the rest are stored as copies.
 */
const WORK_PER_BYTE = 3;
const MIN_WORK = 1024 * 1024;
/** Looking for a byte sequence is far cheaper than decoding. */
const SCAN_DISCOUNT = 8;
/** Shorter files are not worth looking for: their text could appear anywhere, and the copy costs nothing. */
const MIN_CONTENT_BYTES = 12;
const NEEDLE_BYTES = 36;

export type SliceEncoding = "b64" | "raw" | `b64w${number}e${1 | 2}`;
/** Shared by the searches of one message: where the previous attachment ended and the work still allowed. */
export type SliceSearch = { from?: number; work?: number };
export type Slice = { encoding: SliceEncoding; offset: number; length: number; size: number };
export type SliceKey = Slice & { id: string; rawKey: string };

export function sliceKey(id: string, slice: Slice, rawKey: string): string | null {
	const key = `${SLICE_PREFIX}${id}/${slice.encoding}-${slice.offset}-${slice.length}-${slice.size}/${rawKey}`;
	return key.length <= MAX_KEY_LENGTH ? key : null;
}

export function isSliceKey(key: string): boolean {
	return key.startsWith(SLICE_PREFIX);
}

export function parseSliceKey(key: string): SliceKey | null {
	const match = /^mime-slice\/([\w-]+)\/(b64(?:w[1-9]\d{0,3}e[12])?|raw)-(\d{1,15})-(\d{1,15})-(\d{1,15})\/(.+)$/.exec(key);
	if (!match || isSliceKey(match[6])) return null;
	return { id: match[1], encoding: match[2] as SliceEncoding, offset: Number(match[3]), length: Number(match[4]), size: Number(match[5]), rawKey: match[6] };
}

/** The repo's global types leave out Buffer's encoding argument on a parameter; a buffer made here has it. */
const latin1 = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");

/** 1 for the bytes base64 uses; everything else in a body is skipped, as the parser does. */
const BASE64 = new Uint8Array(256);
for (const char of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") BASE64[char.charCodeAt(0)] = 1;

/** Decodes a body that arrives in pieces cut anywhere. The result does not depend on where the cuts are. */
class SliceDecoder {
	private rest = Buffer.alloc(0);
	constructor(private readonly encoding: "b64" | "raw") {}

	push(chunk: Buffer): Buffer {
		if (this.encoding === "raw") return chunk;
		const kept = Buffer.allocUnsafe(this.rest.length + chunk.length);
		kept.set(this.rest);
		let count = this.rest.length;
		for (let at = 0; at < chunk.length; at += 1) {
			const byte = chunk[at];
			if (BASE64[byte]) kept[count++] = byte;
		}
		const whole = count - (count % 4);
		this.rest = Buffer.from(kept.subarray(whole, count));
		return Buffer.from(latin1(kept.subarray(0, whole)), "base64");
	}

	end(): Buffer {
		const last = Buffer.from(latin1(this.rest), "base64");
		this.rest = Buffer.alloc(0);
		return last;
	}
}

const decoderFor = (encoding: SliceEncoding) => new SliceDecoder(encoding === "raw" ? "raw" : "b64");

function* decodeBuffer(raw: Buffer, slice: Pick<Slice, "encoding" | "offset" | "length">): Generator<Buffer> {
	const decoder = decoderFor(slice.encoding);
	const end = slice.offset + slice.length;
	for (let at = slice.offset; at < end; at += CHUNK_BYTES) yield decoder.push(raw.subarray(at, Math.min(at + CHUNK_BYTES, end)));
	yield decoder.end();
}

/** The whole decoded slice, by the same rules every read uses. */
export function decodeSlice(raw: Buffer, slice: Pick<Slice, "encoding" | "offset" | "length">): Buffer {
	return Buffer.concat([...decodeBuffer(raw, slice)]);
}

/** Whether the slice of `raw` decodes to exactly `content`. Stops at the first difference. */
export function sliceEquals(raw: Buffer, slice: Pick<Slice, "encoding" | "offset" | "length">, content: Buffer, search?: SliceSearch): boolean {
	let at = 0;
	for (const chunk of decodeBuffer(raw, slice)) {
		if (search?.work !== undefined) search.work -= Math.min(CHUNK_BYTES, slice.length);
		if (at + chunk.length > content.length || Buffer.compare(chunk, content.subarray(at, at + chunk.length)) !== 0) return false;
		at += chunk.length;
	}
	return at === content.length;
}

const isSpace = (byte: number) => byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;

/** Where a base64 body starting at `offset` ends: the first `-` (a boundary; never base64) or the end of the message. */
function base64End(raw: Buffer, offset: number): number {
	const dash = raw.indexOf(0x2d, offset);
	let end = dash === -1 ? raw.length : dash;
	while (end > offset && isSpace(raw[end - 1])) end -= 1;
	return end;
}

/**
 * The encoding with its line layout, when every line has the same width and nothing else is in between. The slice is
 * already known to decode to `size` bytes: with the line ends and the padding in their places, every other byte must
 * be a base64 character, so any range can be reached by arithmetic.
 */
function withLayout(raw: Buffer, slice: Slice): SliceEncoding {
	const { offset, length, size } = slice;
	const encoded = Math.ceil(size / 3) * 4;
	const padding = (3 - (size % 3)) % 3;
	for (let at = 1; at <= padding; at += 1) if (raw[offset + length - at] !== 0x3d) return "b64";
	const feed = raw.subarray(offset, offset + length).indexOf(0x0a);
	if (feed === -1) return length === encoded && encoded <= 9999 ? `b64w${encoded}e1` : "b64";
	const ending = feed > 0 && raw[offset + feed - 1] === 0x0d ? 2 : 1;
	const width = feed + 1 - ending;
	if (width < 1 || width > 9999 || length !== encoded + Math.floor((encoded - 1) / width) * ending) return "b64";
	for (let at = offset + width; at < offset + length; at += width + ending) {
		if (raw[at + ending - 1] !== 0x0a || (ending === 2 && raw[at] !== 0x0d)) return "b64";
	}
	return `b64w${width}e${ending}`;
}

function find(raw: Buffer, content: Buffer, encoding: "b64" | "raw", search: Required<SliceSearch>): Slice | null {
	const head = content.subarray(0, Math.min(NEEDLE_BYTES, content.length - (content.length % 3)));
	const needle = encoding === "b64" ? Buffer.from(btoa(latin1(head)), "latin1") : head;
	const encodedSize = Math.ceil(content.length / 3) * 4;
	const { from } = search;
	const next = (start: number) => {
		if (search.work <= 0) return -1;
		const found = raw.indexOf(needle, start);
		search.work -= ((found === -1 ? raw.length : found) - start) / SCAN_DISCOUNT;
		return found;
	};
	let tries = 0;
	// Attachments come in the order of the message, so the next one is usually right after the previous one.
	for (const [start, stop] of from > 0 ? [[from, raw.length], [0, from]] : [[0, raw.length]]) {
		for (let offset = next(start); offset !== -1 && offset < stop; offset = next(offset + 1)) {
			if (++tries > MAX_CANDIDATES) return null;
			const length = encoding === "b64" ? base64End(raw, offset) - offset : content.length;
			if (encoding === "b64") search.work -= length / SCAN_DISCOUNT;
			// Padding may be missing, and line breaks add at most a few bytes per line.
			if (encoding === "b64" && (length < encodedSize - 2 || length > encodedSize * 2 + 4)) continue;
			if (offset + length > raw.length) continue;
			const slice: Slice = { encoding, offset, length, size: content.length };
			if (sliceEquals(raw, slice, content, search)) return encoding === "b64" ? { ...slice, encoding: withLayout(raw, slice) } : slice;
		}
	}
	return null;
}

/**
 * Finds the attachment inside the original and proves it: the slice returned decodes to `content` byte for byte.
 * Null when the part is encoded some other way (quoted-printable, changed line ends), was altered while parsing, or
 * the message has spent its work; the caller then stores the copy, as before. Pass the same `search` for every
 * attachment of a message.
 */
export function findSlice(raw: Buffer, content: Buffer, search: SliceSearch = {}): Slice | null {
	const state = search as Required<SliceSearch>;
	state.from ??= 0;
	state.work ??= Math.max(raw.length * WORK_PER_BYTE, MIN_WORK);
	if (content.length < MIN_CONTENT_BYTES || state.work <= 0) return null;
	const slice = find(raw, content, "b64", state) ?? find(raw, content, "raw", state);
	if (slice) state.from = slice.offset + slice.length;
	return slice;
}

/** Reads bytes `offset` to `offset + length` of the decoded attachment, holding one chunk at a time. */
export async function* readSlice(path: string, slice: Slice, offset = 0, length = slice.size): AsyncGenerator<Buffer> {
	if (length <= 0) return;
	const file = await open(path);
	try {
		const decoder = decoderFor(slice.encoding);
		let skip = offset;
		let left = length;
		let at = slice.offset;
		const end = slice.offset + slice.length;
		// Nothing to decode, so the start is reached directly.
		if (slice.encoding === "raw") {
			at += skip;
			skip = 0;
		}
		const layout = /^b64w(\d+)e(\d)$/.exec(slice.encoding);
		if (layout) {
			// Every 4 characters are 3 bytes; the line ends before them are counted, not read.
			const characters = Math.floor(skip / 3) * 4;
			at += characters + Math.floor(characters / Number(layout[1])) * Number(layout[2]);
			skip %= 3;
		}
		for (let done = false; !done && left > 0; ) {
			const buffer = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(end - at, 0)));
			const { bytesRead } = buffer.length ? await file.read(buffer, 0, buffer.length, at) : { bytesRead: 0 };
			at += bytesRead;
			done = bytesRead === 0;
			let chunk = done ? decoder.end() : decoder.push(buffer.subarray(0, bytesRead));
			const skipped = Math.min(skip, chunk.length);
			skip -= skipped;
			chunk = chunk.subarray(skipped, skipped + left);
			left -= chunk.length;
			if (chunk.length) yield chunk;
		}
		// A short file must fail the download, never pass as the whole attachment.
		if (left > 0) throw new Error("The stored original ends before the attachment does");
	} finally {
		await file.close();
	}
}
