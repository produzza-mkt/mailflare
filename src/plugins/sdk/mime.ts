/** SDK entry for building a whole MIME message: sending over SMTP and saving a sent copy over IMAP. */
import type { OutboundProviderMessage } from "./mail-types";

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
	let binary = "";
	for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
	return btoa(binary).replace(/.{1,76}/g, "$&\r\n").trimEnd();
}

const hasNonAscii = (value: string) => /[^\x20-\x7e]/.test(value);

/** RFC 2047 word for a header value that is not plain ASCII. */
export function encodeHeaderText(value: string): string {
	const clean = value.replace(/[\r\n]+/g, " ");
	return hasNonAscii(clean) ? `=?UTF-8?B?${base64(encoder.encode(clean)).replace(/\r\n/g, "")}?=` : clean;
}

/** `Name <a@b>` keeps the address and encodes the name; a bare address passes through. */
export function encodeAddress(value: string): string {
	// Split by position: a pattern with a lazy name next to optional spaces takes quadratic time on long runs of spaces.
	const trimmed = value.trim();
	const open = trimmed.endsWith(">") ? trimmed.lastIndexOf("<") : -1;
	const address = open >= 0 ? trimmed.slice(open + 1, -1) : "";
	const rawName = open >= 0 ? trimmed.slice(0, open).trim() : "";
	if (!address || address.includes(">") || /[\r\n\u2028\u2029]/.test(rawName)) return value.replace(/[\r\n]+/g, "").trim();
	const name = rawName.replace(/^"(.*)"$/, "$1").replace(/\\"/g, '"');
	if (!name) return `<${address}>`;
	return hasNonAscii(name) ? `${encodeHeaderText(name)} <${address}>` : `"${name.replace(/(["\\])/g, "\\$1")}" <${address}>`;
}

/** The bare address of `Name <a@b>` or `a@b`, used for the SMTP envelope. */
export function envelopeAddress(value: string): string {
	return (value.match(/<([^<>]+)>/)?.[1] ?? value).trim();
}

const boundary = (label: string) => `=_${label}_${crypto.randomUUID().replace(/-/g, "")}`;

function part(type: string, body: string): string {
	return `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${base64(encoder.encode(body))}`;
}

/**
 * The whole message as MIME text. Bcc is left out of the headers on purpose; the caller adds those recipients to the
 * envelope. `bcc` keeps it, for the sender's own copy.
 */
export function buildMime(message: OutboundProviderMessage, messageId: string, options: { bcc?: boolean } = {}): string {
	const extra = Object.entries(message.headers ?? {}).filter(([name]) => !/^(message-id|from|to|cc|bcc|subject|date|mime-version|content-type|content-transfer-encoding)$/i.test(name));
	const lines = [
		`Message-ID: ${messageId}`,
		`Date: ${new Date().toUTCString().replace("GMT", "+0000")}`,
		`From: ${encodeAddress(message.from)}`,
		`To: ${message.to.map(encodeAddress).join(", ")}`,
		...(message.cc?.length ? [`Cc: ${message.cc.map(encodeAddress).join(", ")}`] : []),
		...(options.bcc && message.bcc?.length ? [`Bcc: ${message.bcc.map(encodeAddress).join(", ")}`] : []),
		`Subject: ${encodeHeaderText(message.subject)}`,
		"MIME-Version: 1.0",
		...extra.map(([name, value]) => `${name.replace(/[^\x21-\x39\x3b-\x7e]/g, "")}: ${encodeHeaderText(value)}`),
	];
	const text = message.text ?? (message.html ? "" : " ");
	const body = message.html !== undefined && text !== ""
		? (() => {
			const alt = boundary("alt");
			return { type: `multipart/alternative; boundary="${alt}"`, content: `--${alt}\r\n${part("text/plain", text)}\r\n--${alt}\r\n${part("text/html", message.html)}\r\n--${alt}--` };
		})()
		: message.html !== undefined
			? { type: "text/html; charset=utf-8", content: base64(encoder.encode(message.html)), encoded: true }
			: { type: "text/plain; charset=utf-8", content: base64(encoder.encode(text)), encoded: true };
	const attachments = message.attachments ?? [];
	if (!attachments.length) {
		if ("encoded" in body) return `${lines.join("\r\n")}\r\nContent-Type: ${body.type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.content}\r\n`;
		return `${lines.join("\r\n")}\r\nContent-Type: ${body.type}\r\n\r\n${body.content}\r\n`;
	}
	const mixed = boundary("mixed");
	const first = "encoded" in body ? `Content-Type: ${body.type}\r\nContent-Transfer-Encoding: base64\r\n\r\n${body.content}` : `Content-Type: ${body.type}\r\n\r\n${body.content}`;
	const files = attachments.map((file) => {
		const name = encodeHeaderText(file.filename).replace(/(["\\])/g, "\\$1");
		const headers = [
			`Content-Type: ${file.type || "application/octet-stream"}; name="${name}"`,
			"Content-Transfer-Encoding: base64",
			`Content-Disposition: ${file.disposition}; filename="${name}"`,
			...(file.contentId ? [`Content-ID: <${file.contentId.replace(/^<|>$/g, "")}>`] : []),
		];
		return `--${mixed}\r\n${headers.join("\r\n")}\r\n\r\n${base64(new Uint8Array(file.content))}`;
	});
	return `${lines.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${mixed}"\r\n\r\n--${mixed}\r\n${first}\r\n${files.join("\r\n")}\r\n--${mixed}--\r\n`;
}
