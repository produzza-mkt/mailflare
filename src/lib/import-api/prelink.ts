import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { getDb } from "@/db";
import { apiKeys, auditLogs, importAudit, users } from "@/db/schema";
import { readOidcConfig } from "@/lib/auth/oidc/config";
import { findIdentityBySubject, getIdentity, preBindIdentity, sameIdentity } from "@/lib/auth/oidc/identities";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { fail, type ImportContext } from "./context";

/**
 * Fork (rc2 P6, docs/import-api.md "Pre-binding to the SSO identity"): an imported account gets a random password
 * nobody knows, so the first provider sign-in could not confirm it (docs/sso-oidc.md, "Binding"). The import binds it
 * to the person's provider identity instead: `oidcSubject` is the `sub` the provider gives that person; the issuer is
 * always the configured `OIDC_ISSUER`, never the caller's. Recorded like the primary admin's `bind` (state
 * `unmonitored`, audit `auth.oidc_bound`), with `source: "import"` and the credential.
 *
 * This must not reopen A1 (an identity bound to an account someone else can sign in to): an import credential is a
 * bearer token, so it pre-binds only an account it may treat as nobody's yet. An account it creates in this call, or
 * one an import credential created before (`import_audit`: `POST accounts` answered 201 for it), that nobody has ever
 * signed in to and that is not an admin. "Signed in" covers the web (`users.last_sign_in_at`) and, since rc2 F1, an API
 * key, device key or app password that was used (`api_keys.last_used_at`), and any device key (it only exists after a
 * mobile sign-in). A revoked key or app password loses its row, so its sign-in in the audit log (`auth.device_login`,
 * `auth.app_password_login`) counts too. Any other account is bound by the primary admin, with step-up.
 */

export type Prelink = { issuer: string; subject: string };

const MAX_SUBJECT = 191;

/** `oidcSubject` of a request body: null when absent, else the binding to make or the refusal to answer. */
export function readPrelink(env: CloudflareEnv, body: Record<string, unknown>): { prelink: Prelink | null } | { refusal: Response } {
	if (body.oidcSubject === undefined) return { prelink: null };
	const subject = typeof body.oidcSubject === "string" ? body.oidcSubject.trim() : "";
	if (!subject || subject.length > MAX_SUBJECT || /[\u0000-\u001f\u007f]/.test(subject)) {
		return { refusal: fail(400, `oidcSubject must be a non-empty string of at most ${MAX_SUBJECT} characters`, "oidc_subject_invalid") };
	}
	const config = readOidcConfig(env);
	if (!config) return { refusal: fail(422, "Single sign-on is not configured: an account cannot be pre-bound to a provider identity", "oidc_not_configured") };
	return { prelink: { issuer: config.issuer, subject } };
}

export const subjectTaken = () => fail(409, "This provider identity is bound to another account", "oidc_subject_taken");
const accountBound = () => fail(409, "The account is bound to another provider identity", "oidc_account_bound");
const refused = () => fail(409, "This account cannot be pre-bound by the import: the primary admin binds it (admin, OIDC accounts)", "oidc_prelink_refused");

/** Whether another account holds this identity (checked before an account is created, so a refusal creates nothing). */
export async function prelinkSubjectTaken(env: CloudflareEnv, prelink: Prelink): Promise<boolean> {
	return !!(await findIdentityBySubject(env, prelink.issuer, prelink.subject));
}

/**
 * Binds `userId` to the identity. Null when it is bound to it now (this call or before: a repeat changes nothing and
 * writes no audit row), else the refusal. `created`: the account was created by this very call.
 */
export async function applyPrelink(ctx: ImportContext, prelink: Prelink, userId: string, created: boolean): Promise<Response | null> {
	const { env } = ctx;
	const current = await getIdentity(env, userId);
	if (current) return sameIdentity(current, prelink.issuer, prelink.subject) ? null : accountBound();
	if (await prelinkSubjectTaken(env, prelink)) return subjectTaken();
	if (!(await mayPrelink(ctx, userId, created))) return refused();
	if (!(await preBindIdentity(env, userId, prelink.issuer, prelink.subject))) {
		// Bound in the meantime: fine if it is this very binding.
		const now = await getIdentity(env, userId);
		if (now) return sameIdentity(now, prelink.issuer, prelink.subject) ? null : accountBound();
		return subjectTaken();
	}
	await createAuditLog(env, {
		actorUserId: ctx.auth.actor.id,
		targetUserId: userId,
		action: "auth.oidc_bound",
		metadata: { issuer: prelink.issuer, subject: prelink.subject, by: "import", source: "import", credentialId: ctx.auth.credential.id },
	});
	return null;
}

async function mayPrelink(ctx: ImportContext, userId: string, created: boolean): Promise<boolean> {
	// Read the primary: a replica could miss a sign-in or a role change made a moment ago.
	const db = getDb({ DB: ctx.env.DB_PRIMARY ?? ctx.env.DB } as CloudflareEnv);
	const [user] = await db.select({ id: users.id, role: users.role, isPrimaryAdmin: users.isPrimaryAdmin, lastSignInAt: users.lastSignInAt, deletedAt: users.deletedAt }).from(users).where(eq(users.id, userId)).limit(1);
	if (!user || user.deletedAt || user.role === "admin" || user.isPrimaryAdmin || user.id === ctx.auth.actor.id || user.lastSignInAt) return false;
	const [used] = await db
		.select({ id: apiKeys.id })
		.from(apiKeys)
		.where(and(eq(apiKeys.userId, userId), or(isNotNull(apiKeys.lastUsedAt), eq(apiKeys.kind, "device"))))
		.limit(1);
	if (used) return false;
	const [signedIn] = await db
		.select({ id: auditLogs.id })
		.from(auditLogs)
		.where(and(eq(auditLogs.targetUserId, userId), inArray(auditLogs.action, ["auth.device_login", "auth.app_password_login"])))
		.limit(1);
	if (signedIn) return false;
	if (created) return true;
	const [made] = await db
		.select({ id: importAudit.id })
		.from(importAudit)
		.where(and(eq(importAudit.action, "POST accounts"), eq(importAudit.outcome, "201"), eq(importAudit.targetUserId, userId)))
		.limit(1);
	return !!made;
}
