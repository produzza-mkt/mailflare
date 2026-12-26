import { and, eq, gt } from "drizzle-orm";
import { getDb } from "@/db";
import { loginChallenges } from "@/db/schema";
import { newId } from "@/lib/ids";
import { hashSessionToken } from "@/lib/auth/session";

const CHALLENGE_MINUTES = 5;

/**
 * What a challenge may be traded for. The two share a table, so the purpose is part of the stored hash: a
 * second-factor challenge only proves the password and must never be accepted as a phone link, which signs in.
 */
export type ChallengePurpose = "mfa" | "phone";

function hashChallenge(token: string, purpose: ChallengePurpose): Promise<string> {
	return hashSessionToken(purpose === "mfa" ? token : `${purpose}:${token}`);
}

/** Issued once the password is right (the second factor completes it), or to sign a phone in from an open session. */
export async function createLoginChallenge(env: CloudflareEnv, userId: string, purpose: ChallengePurpose = "mfa"): Promise<string> {
	const db = getDb(env);
	const token = newId(purpose);
	const expiresAt = new Date(Date.now() + CHALLENGE_MINUTES * 60 * 1000);
	await db.insert(loginChallenges).values({ id: newId(), userId, tokenHash: await hashChallenge(token, purpose), expiresAt });
	return token;
}

/** Look a challenge up without consuming it, so a wrong factor can be retried within the window. */
export async function getLoginChallengeUserId(env: CloudflareEnv, token: string, purpose: ChallengePurpose = "mfa"): Promise<string | null> {
	const db = getDb(env);
	const [row] = await db
		.select({ userId: loginChallenges.userId })
		.from(loginChallenges)
		.where(and(eq(loginChallenges.tokenHash, await hashChallenge(token, purpose)), gt(loginChallenges.expiresAt, new Date())))
		.limit(1);
	return row?.userId ?? null;
}

/** Returns false when another request already redeemed this challenge. */
export async function consumeLoginChallenge(env: CloudflareEnv, token: string, purpose: ChallengePurpose = "mfa"): Promise<boolean> {
	const db = getDb(env);
	const rows = await db
		.delete(loginChallenges)
		.where(and(eq(loginChallenges.tokenHash, await hashChallenge(token, purpose)), gt(loginChallenges.expiresAt, new Date())))
		.returning({ id: loginChallenges.id });
	return rows.length > 0;
}
