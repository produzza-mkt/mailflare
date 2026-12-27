import { and, eq } from "drizzle-orm";
import { getDb } from "@/db";
import { userIdentities, users } from "@/db/schema";
import { isUniqueConstraintError } from "@/lib/database-errors";
import { newId } from "@/lib/ids";

export async function findIdentity(
	env: CloudflareEnv,
	issuer: string,
	subject: string,
): Promise<{ identityId: string; user: typeof users.$inferSelect } | null> {
	const [row] = await getDb(env)
		.select({ identityId: userIdentities.id, user: users })
		.from(userIdentities)
		.innerJoin(users, eq(users.id, userIdentities.userId))
		.where(and(eq(userIdentities.issuer, issuer), eq(userIdentities.subject, subject)))
		.limit(1);
	return row ?? null;
}

/** `conflict` when the identity is linked to any account or the account already has a link for this issuer. */
export async function linkIdentity(
	env: CloudflareEnv,
	input: { userId: string; issuer: string; subject: string },
): Promise<"linked" | "conflict"> {
	try {
		await getDb(env).insert(userIdentities).values({ id: newId(), userId: input.userId, issuer: input.issuer, subject: input.subject });
		return "linked";
	} catch (error) {
		if (isUniqueConstraintError(error)) return "conflict";
		throw error;
	}
}

export async function unlinkIdentity(env: CloudflareEnv, userId: string, issuer: string): Promise<boolean> {
	const removed = await getDb(env)
		.delete(userIdentities)
		.where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)))
		.returning({ id: userIdentities.id });
	return removed.length > 0;
}

export async function getLinkedIdentity(env: CloudflareEnv, userId: string, issuer: string): Promise<{ createdAt: Date } | null> {
	const [row] = await getDb(env)
		.select({ createdAt: userIdentities.createdAt })
		.from(userIdentities)
		.where(and(eq(userIdentities.userId, userId), eq(userIdentities.issuer, issuer)))
		.limit(1);
	return row ?? null;
}

export async function touchIdentity(env: CloudflareEnv, identityId: string): Promise<void> {
	await getDb(env).update(userIdentities).set({ lastLoginAt: new Date() }).where(eq(userIdentities.id, identityId));
}
