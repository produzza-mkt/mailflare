import { authFetch } from "@/lib/auth/client";
import { requestError } from "@/lib/http/client-error";
import type { AppPasswordList, CreatedAppPassword, NewAppPassword } from "./app-passwords-types";

/** "abcdefghijklmnop" becomes "abcd efgh ijkl mnop", easier to type on a phone. The server ignores the spaces. */
export function groupAppPassword(password: string): string {
	return password.replace(/(.{4})(?=.)/g, "$1 ");
}

const PROTOCOL_NAMES: Record<string, string> = { jmap: "JMAP", caldav: "CalDAV", carddav: "CardDAV", imap: "IMAP", submission: "SMTP" };

/** Protocol names are technical terms, so they are not translated. */
export function appPasswordProtocolName(protocol: string): string {
	return PROTOCOL_NAMES[protocol] ?? protocol;
}

/** The addresses a calendar or contacts app asks for. The user id is encoded as one path segment. */
export function davConnectionUrls(origin: string, userId: string) {
	const id = encodeURIComponent(userId);
	return {
		base: `${origin}/dav/`,
		caldav: `${origin}/dav/calendars/${id}/default/`,
		carddav: `${origin}/dav/addressbooks/${id}/default/`,
		host: new URL(origin).host,
	};
}

/**
 * The create form, kept in this tab's sessionStorage while an OIDC confirmation leaves the page
 * (it holds no secret). It carries every choice the form offers: the name, the protocols (JMAP,
 * CalDAV/CardDAV, IMAP, SMTP submission, whatever this server lists) and the mailboxes, so an
 * account that signs in only through SSO can create any kind of app password.
 */
export type AppPasswordOidcDraft = { name: string; protocols: string[]; mailboxIds: string[]; username: string; savedAt: number };

/** How long a saved draft survives a trip to the identity provider. */
export const APP_PASSWORD_OIDC_DRAFT_TTL_MS = 15 * 60_000;

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

export function encodeAppPasswordOidcDraft(draft: AppPasswordOidcDraft): string {
	return JSON.stringify(draft);
}

/** The saved draft, or `null` when there is none, it is malformed, or it is older than the TTL. */
export function decodeAppPasswordOidcDraft(raw: string | null, now: number): AppPasswordOidcDraft | null {
	if (!raw) return null;
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return null;
	}
	if (!value || typeof value !== "object") return null;
	const draft = value as Record<string, unknown>;
	if (typeof draft.name !== "string" || typeof draft.username !== "string" || typeof draft.savedAt !== "number") return null;
	if (!isStringList(draft.protocols) || !isStringList(draft.mailboxIds)) return null;
	if (!(now - draft.savedAt < APP_PASSWORD_OIDC_DRAFT_TTL_MS)) return null;
	return { name: draft.name, protocols: draft.protocols, mailboxIds: draft.mailboxIds, username: draft.username, savedAt: draft.savedAt };
}

/** A live region only speaks when its text changes, so every other copy of the same value gets a trailing no-break space. */
export function copyAnnouncement(text: string, count: number): string {
	return count % 2 ? text : `${text}\u00A0`;
}

export async function loadAppPasswords(): Promise<AppPasswordList> {
	const res = await authFetch("/api/app-passwords");
	const data = (await res.json().catch(() => ({}))) as Partial<AppPasswordList> & { error?: unknown };
	if (!res.ok || !data.appPasswords || !data.availableProtocols || !data.dav) throw requestError(data, "Could not load app passwords");
	return { appPasswords: data.appPasswords, availableProtocols: data.availableProtocols, dav: data.dav };
}

/** `stepUpToken` comes from the confirmation dialog; a 401 here means that proof was refused, not that the session ended. */
export async function createAppPassword(input: NewAppPassword, stepUpToken: string): Promise<CreatedAppPassword> {
	const res = await authFetch("/api/app-passwords", {
		method: "POST",
		redirectOnUnauthorized: false,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...input, stepUpToken }),
	});
	const data = (await res.json().catch(() => ({}))) as Partial<CreatedAppPassword> & { error?: unknown; code?: unknown };
	if (!res.ok || !data.key || !data.id) throw requestError(data, "Could not create the app password");
	return { id: data.id, key: data.key, name: input.name, protocols: data.protocols ?? input.protocols, mailboxIds: data.mailboxIds ?? input.mailboxIds };
}

export async function revokeAppPassword(id: string): Promise<void> {
	const res = await authFetch(`/api/app-passwords/${encodeURIComponent(id)}`, { method: "DELETE" });
	if (!res.ok) throw requestError((await res.json().catch(() => ({}))) as { error?: unknown }, "Could not revoke the app password");
}
