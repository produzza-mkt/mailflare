import type { RevisionPing } from "./types";

export function parseRevisionPing(message: string): RevisionPing | null {
	let ping: Partial<RevisionPing> | null;
	try {
		ping = JSON.parse(message);
	} catch {
		return null;
	}
	if (ping?.type !== "ping" || (ping.revision !== null && typeof ping.revision !== "string")) return null;
	return { type: "ping", revision: ping.revision };
}
