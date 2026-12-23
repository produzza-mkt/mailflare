import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import { getDb } from "@/db";
import { oidcAttempts } from "@/db/schema";
import { newId } from "@/lib/ids";
import { randomToken, sha256Hex } from "@/lib/auth/oidc/protocol";

export const OIDC_COOKIE = "ep_oidc";
const ATTEMPT_MINUTES = 10;
const TICKET_MINUTES = 2;
const MAX_BINDINGS = 6;
const SEPARATOR = "~";

/** Bindings of the attempts in flight in this browser (several tabs may be signing in). */
export function readOidcBindings(request: Request): string[] {
	const cookie = request.headers.get("Cookie") ?? "";
	const match = cookie.match(new RegExp(`(?:^|;\\s*)${OIDC_COOKIE}=([^;]+)`));
	if (!match) return [];
	try {
		return decodeURIComponent(match[1]).split(SEPARATOR).filter(Boolean).slice(-MAX_BINDINGS);
	} catch {
		return [];
	}
}

function serializeBindings(bindings: string[]): string {
	return encodeURIComponent(Array.from(new Set(bindings)).slice(-MAX_BINDINGS).join(SEPARATOR));
}

function cookieAttributes(maxAge: number): string {
	const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
	return `Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function setOidcCookie(headers: Headers, binding: string, existing: string[] = []): void {
	headers.append("Set-Cookie", `${OIDC_COOKIE}=${serializeBindings([...existing, binding])}; ${cookieAttributes(ATTEMPT_MINUTES * 60)}`);
}

/** Removes only the attempt that just completed; clears the cookie when none is left. */
export function removeOidcBinding(headers: Headers, request: Request, usedBinding: string): void {
	const remaining = readOidcBindings(request).filter((binding) => binding !== usedBinding);
	if (remaining.length === 0) {
		headers.append("Set-Cookie", `${OIDC_COOKIE}=; ${cookieAttributes(0)}`);
		return;
	}
	headers.append("Set-Cookie", `${OIDC_COOKIE}=${serializeBindings(remaining)}; ${cookieAttributes(ATTEMPT_MINUTES * 60)}`);
}

type AttemptRow = typeof oidcAttempts.$inferSelect;

/**
 * Atomically burns one row by the hash of its bearer value. The conditional update is what
 * stops a replayed state or ticket, even under concurrent requests.
 */
async function claimRow(
	env: CloudflareEnv,
	input: { value: string; purposes: AttemptRow["purpose"][]; bindings: string[] },
): Promise<{ row: AttemptRow; binding: string } | null> {
	if (input.bindings.length === 0) return null;
	const db = getDb(env);
	const hashes = await Promise.all(input.bindings.map(sha256Hex));
	const [row] = await db
		.select()
		.from(oidcAttempts)
		.where(
			and(
				eq(oidcAttempts.stateHash, await sha256Hex(input.value)),
				inArray(oidcAttempts.purpose, input.purposes),
				inArray(oidcAttempts.bindingHash, hashes),
				isNull(oidcAttempts.usedAt),
				gt(oidcAttempts.expiresAt, new Date()),
			),
		)
		.limit(1);
	if (!row) return null;
	const binding = input.bindings[hashes.indexOf(row.bindingHash)];
	if (!binding) return null;
	const claimed = await db
		.update(oidcAttempts)
		.set({ usedAt: new Date() })
		.where(and(eq(oidcAttempts.id, row.id), isNull(oidcAttempts.usedAt)))
		.returning({ id: oidcAttempts.id });
	if (!claimed.length) return null;
	return { row, binding };
}

export async function createAttempt(
	env: CloudflareEnv,
	input: { purpose: "login" | "link" | "setup" | "step_up"; userId?: string | null },
): Promise<{ state: string; nonce: string; codeVerifier: string; binding: string }> {
	const db = getDb(env);
	const state = randomToken();
	const nonce = randomToken();
	const codeVerifier = randomToken();
	const binding = randomToken();
	await db.insert(oidcAttempts).values({
		id: newId(),
		stateHash: await sha256Hex(state),
		purpose: input.purpose,
		nonceHash: await sha256Hex(nonce),
		codeVerifier,
		userId: input.userId ?? null,
		bindingHash: await sha256Hex(binding),
		expiresAt: new Date(Date.now() + ATTEMPT_MINUTES * 60 * 1000),
	});
	return { state, nonce, codeVerifier, binding };
}

export async function consumeAttempt(
	env: CloudflareEnv,
	input: { state: string; bindings: string[] },
): Promise<{ purpose: "login" | "link" | "setup" | "step_up"; nonceHash: string; codeVerifier: string; userId: string | null; binding: string; createdAt: Date } | null> {
	const claimed = await claimRow(env, { value: input.state, purposes: ["login", "link", "setup", "step_up"], bindings: input.bindings });
	if (!claimed) return null;
	const { row, binding } = claimed;
	if ((row.purpose !== "login" && row.purpose !== "link" && row.purpose !== "setup" && row.purpose !== "step_up") || !row.nonceHash || !row.codeVerifier) return null;
	return { purpose: row.purpose, nonceHash: row.nonceHash, codeVerifier: row.codeVerifier, userId: row.userId, binding, createdAt: row.createdAt };
}

/** What a ticket is good for: a session, or one re-authentication of the session that asked. Never the other. */
type TicketPurpose = "ticket" | "step_up_ticket";

/** A two-minute, single-use hand-off for the verified user; only its hash is stored. */
export async function createTicket(env: CloudflareEnv, input: { userId: string; binding: string; purpose?: TicketPurpose }): Promise<string> {
	const ticket = newId("oit");
	await getDb(env)
		.insert(oidcAttempts)
		.values({
			id: newId(),
			stateHash: await sha256Hex(ticket),
			purpose: input.purpose ?? "ticket",
			userId: input.userId,
			bindingHash: await sha256Hex(input.binding),
			expiresAt: new Date(Date.now() + TICKET_MINUTES * 60 * 1000),
		});
	return ticket;
}

export async function consumeTicket(
	env: CloudflareEnv,
	input: { ticket: string; bindings: string[]; purpose?: TicketPurpose },
): Promise<{ userId: string; binding: string } | null> {
	const claimed = await claimRow(env, { value: input.ticket, purposes: [input.purpose ?? "ticket"], bindings: input.bindings });
	if (!claimed?.row.userId) return null;
	return { userId: claimed.row.userId, binding: claimed.binding };
}
