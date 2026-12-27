import { and, eq, gt, inArray, isNull, notExists, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { oidcAttempts, userIdentities, users } from "@/db/schema";
import { newId } from "@/lib/ids";
import { sha256Hex } from "@/lib/auth/oidc/protocol";
import { getBranding } from "@/lib/branding/service";
import { sendSystemEmail } from "@/lib/email/system-mail";
import type { Translator } from "@/lib/i18n/utils";
import { buildSsoSetupEmail, setupLinkUrl, SETUP_LINK_DAYS } from "./setup-utils";

const MAX_USERS = 200;
/** A setup link is a row of `oidc_attempts` that is never claimed by a browser; the binding column is unused. */
const NO_BINDING = "-";

export type UserWithoutSso = { id: string; name: string; email: string; resetEmail: string | null; role: "admin" | "user" };

/** Accounts that can sign in but have no identity at this issuer. */
export async function listUsersWithoutSso(env: CloudflareEnv, issuer: string): Promise<UserWithoutSso[]> {
	const db = getDb(env);
	return db
		.select({ id: users.id, name: users.name, email: users.email, resetEmail: users.resetEmail, role: users.role })
		.from(users)
		.where(
			and(
				eq(users.disabled, false),
				isNull(users.deletedAt),
				notExists(db.select({ one: sql`1` }).from(userIdentities).where(and(eq(userIdentities.userId, users.id), eq(userIdentities.issuer, issuer)))),
			),
		)
		.orderBy(users.email) as Promise<UserWithoutSso[]>;
}

/** Ids of the accounts that have an identity at this issuer. */
export async function listLinkedUserIds(env: CloudflareEnv, issuer: string): Promise<string[]> {
	const rows = await getDb(env).select({ userId: userIdentities.userId }).from(userIdentities).where(eq(userIdentities.issuer, issuer));
	return rows.map((row) => row.userId);
}

/** A fresh one-time link for the user; an older unused one stops working. */
export async function createSetupLink(env: CloudflareEnv, userId: string): Promise<string> {
	const db = getDb(env);
	await db.delete(oidcAttempts).where(and(eq(oidcAttempts.userId, userId), eq(oidcAttempts.purpose, "setup_link")));
	const token = newId("oss");
	await db.insert(oidcAttempts).values({
		id: newId(),
		stateHash: await sha256Hex(token),
		purpose: "setup_link",
		userId,
		bindingHash: NO_BINDING,
		expiresAt: new Date(Date.now() + SETUP_LINK_DAYS * 24 * 60 * 60 * 1000),
	});
	return token;
}

/** The account a valid, unused, unexpired setup link belongs to. */
export async function readSetupLink(env: CloudflareEnv, token: string): Promise<{ userId: string } | null> {
	if (!token || token.length > 200) return null;
	const db = getDb(env);
	const [row] = await db
		.select({ userId: oidcAttempts.userId })
		.from(oidcAttempts)
		.where(
			and(
				eq(oidcAttempts.stateHash, await sha256Hex(token)),
				eq(oidcAttempts.purpose, "setup_link"),
				isNull(oidcAttempts.usedAt),
				gt(oidcAttempts.expiresAt, new Date()),
			),
		)
		.limit(1);
	if (!row?.userId) return null;
	const [user] = await db.select({ disabled: users.disabled, deletedAt: users.deletedAt }).from(users).where(eq(users.id, row.userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) return null;
	return { userId: row.userId };
}

/** Removes the account's setup links once it has an identity. */
export async function finishSetup(env: CloudflareEnv, userId: string): Promise<void> {
	await getDb(env).delete(oidcAttempts).where(and(eq(oidcAttempts.userId, userId), eq(oidcAttempts.purpose, "setup_link")));
}

export type SetupResult = { userId: string; email: string; status: "sent" | "no_recovery_email" | "no_sender" | "failed"; link?: string };

/** Mails each account a setup link at its recovery address. Accounts without one (or when nothing can send) are reported. */
export async function sendSetupEmails(
	env: CloudflareEnv,
	input: { userIds: string[]; origin: string; label: string; t: Translator },
): Promise<SetupResult[]> {
	const ids = Array.from(new Set(input.userIds)).slice(0, MAX_USERS);
	if (ids.length === 0) return [];
	const rows = await getDb(env)
		.select({ id: users.id, email: users.email, resetEmail: users.resetEmail, disabled: users.disabled, deletedAt: users.deletedAt })
		.from(users)
		.where(inArray(users.id, ids));
	const { appName } = await getBranding(env);
	const results: SetupResult[] = [];
	for (const row of rows) {
		if (row.disabled || row.deletedAt) continue;
		if (!row.resetEmail) {
			results.push({ userId: row.id, email: row.email, status: "no_recovery_email" });
			continue;
		}
		try {
			const link = setupLinkUrl(input.origin, await createSetupLink(env, row.id));
			const sent = await sendSystemEmail(env, {
				to: row.resetEmail,
				...buildSsoSetupEmail(input.t, { email: row.email, appName, label: input.label, link, days: SETUP_LINK_DAYS }),
			});
			results.push({ userId: row.id, email: row.email, status: sent ? "sent" : "no_sender" });
		} catch (error) {
			console.error("SSO setup email failed", error);
			results.push({ userId: row.id, email: row.email, status: "failed" });
		}
	}
	return results;
}

/** One link per account, for the admin to hand over. */
export async function createSetupLinks(env: CloudflareEnv, input: { userIds: string[]; origin: string }): Promise<{ userId: string; email: string; link: string }[]> {
	const ids = Array.from(new Set(input.userIds)).slice(0, MAX_USERS);
	if (ids.length === 0) return [];
	const rows = await getDb(env)
		.select({ id: users.id, email: users.email, disabled: users.disabled, deletedAt: users.deletedAt })
		.from(users)
		.where(inArray(users.id, ids));
	const out: { userId: string; email: string; link: string }[] = [];
	for (const row of rows) {
		if (row.disabled || row.deletedAt) continue;
		out.push({ userId: row.id, email: row.email, link: setupLinkUrl(input.origin, await createSetupLink(env, row.id)) });
	}
	return out;
}
