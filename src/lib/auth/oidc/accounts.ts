import { eq, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, users } from "@/db/schema";
import { createAccountResponse } from "@/app/api/accounts/create";
import { countPasskeys } from "@/lib/auth/webauthn/credentials";
import { countUnusedRecoveryCodes } from "@/lib/auth/recovery-codes";
import { canManageUsers } from "@/lib/auth/admin";
import { getLicenseEntitlements } from "@/lib/licenses/service";
import { getAccountSeatError } from "@/lib/licenses/seats";
import { createUserAccountSchema } from "@/lib/validators";
import type { StepUpAction } from "@/lib/auth/webauthn/step-up-types";
import type { IdTokenClaims, OidcConfig, OidcErrorCode } from "./types";
import { displayNameFromClaims, isEmailVerified, normalizeClaimEmail, randomToken } from "./utils";

type User = typeof users.$inferSelect;
export type OidcAccountResult = { ok: true; user: User; created: boolean } | { ok: false; code: OidcErrorCode };

/**
 * Version 1 account matching: the ID token's `email`, compared case-insensitively with `users.email`,
 * and only when the provider asserts `email_verified: true`. No `sub` is stored, so this trusts the
 * configured issuer to assert verified addresses honestly; anyone who can make that issuer assert an
 * address can sign in as its account. Configure only an issuer the operator controls. Binding accounts
 * to `sub` is a planned follow-up (it needs a schema change).
 */
export async function findUserForClaims(env: CloudflareEnv, claims: IdTokenClaims): Promise<{ email: string; user: User | null } | { code: OidcErrorCode }> {
	if (!isEmailVerified(claims.email_verified)) return { code: "email_unverified" };
	const email = normalizeClaimEmail(claims.email);
	if (!email) return { code: "email_unverified" };
	// Read the primary: a replica could still show an account that was just disabled.
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB } as CloudflareEnv);
	const [user] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);
	return { email, user: user ?? null };
}

export async function resolveOidcAccount(env: CloudflareEnv, config: OidcConfig, claims: IdTokenClaims): Promise<OidcAccountResult> {
	const found = await findUserForClaims(env, claims);
	if ("code" in found) return { ok: false, code: found.code };
	if (found.user) {
		if (found.user.disabled || found.user.deletedAt) return { ok: false, code: "account_disabled" };
		return { ok: true, user: found.user, created: false };
	}
	if (!config.autoProvision) return { ok: false, code: "no_account" };
	return provisionOidcAccount(env, found.email, claims);
}

/**
 * Create the account for a verified address on a domain this installation manages, through the same
 * `createAccountResponse` the admin dashboard, API and MCP use: the seat check, address rules, mailbox
 * and routing rule all apply. The acting admin is the owner of the address's domain. An address on any
 * other domain, a local part the admin form would refuse, or a full license is refused instead of
 * creating a half-valid account.
 *
 * The account gets a random password nobody is ever shown, not the passwordless sentinel: the
 * `users_last_password_update` trigger (migration 0080) forbids an account without a password or a
 * passkey, and an OIDC identity is not a sign-in method the database knows about.
 */
export async function provisionOidcAccount(env: CloudflareEnv, email: string, claims: IdTokenClaims): Promise<OidcAccountResult> {
	const db = getDb(env);
	const at = email.lastIndexOf("@");
	const localPart = email.slice(0, at);
	const hostname = email.slice(at + 1);
	const [domain] = await db.select().from(domains).where(eq(domains.hostname, hostname)).limit(1);
	if (!domain?.userId) return { ok: false, code: "provision_domain" };
	const [owner] = await db.select().from(users).where(eq(users.id, domain.userId)).limit(1);
	if (!owner || owner.role !== "admin" || owner.disabled || owner.deletedAt) return { ok: false, code: "provision_domain" };
	// The same permission the admin create route asks of the acting admin.
	if (!canManageUsers(owner)) return { ok: false, code: "provision_failed" };
	if (!(await getLicenseEntitlements(env)).canManageAccounts || (await getAccountSeatError(env))) return { ok: false, code: "provision_seats" };
	const parsed = createUserAccountSchema.safeParse({
		username: localPart,
		domainId: domain.id,
		password: randomToken(32),
		role: "user",
		// Only the address the provider asserted, not the same local part on every domain.
		useAllDomains: false,
		aliases: [],
	});
	if (!parsed.success) return { ok: false, code: "provision_domain" };
	const response = await createAccountResponse(env, owner, parsed.data);
	const body = (await response.json().catch(() => null)) as { account?: { id?: string }; error?: unknown } | null;
	if (response.status === 403) return { ok: false, code: "provision_seats" };
	const userId = response.status === 201 ? body?.account?.id : undefined;
	if (!userId && response.status === 409) {
		// Another sign-in for the same address may have created it a moment ago.
		const [existing] = await db.select().from(users).where(sql`lower(${users.email}) = ${email}`).limit(1);
		if (existing && !existing.disabled && !existing.deletedAt) return { ok: true, user: existing, created: false };
	}
	if (!userId) {
		console.warn(`OIDC account provisioning failed with HTTP ${response.status}: ${typeof body?.error === "string" ? body.error : "no detail"}`);
		return { ok: false, code: "provision_failed" };
	}
	const name = displayNameFromClaims(claims, localPart);
	await db.update(users).set({ name }).where(eq(users.id, userId));
	const [user] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
	return user ? { ok: true, user, created: true } : { ok: false, code: "provision_failed" };
}

/**
 * MFA policy for an SSO sign-in: an account that requires a second step still proves it locally
 * (passkey, authenticator or recovery code, through the usual login challenge) unless the operator
 * set `OIDC_TRUST_MFA`, which treats the provider's own sign-in as that step.
 * Returns the challenge methods, an empty list when no step is needed, or null when one is needed
 * but the account has no usable factor.
 */
export async function secondFactorMethods(env: CloudflareEnv, config: OidcConfig, user: User): Promise<string[] | null> {
	if (!user.requireSecondFactor || config.trustMfa) return [];
	const [passkeys, recoveryCodes] = await Promise.all([countPasskeys(env, user.id), countUnusedRecoveryCodes(env, user.id)]);
	const methods = [
		...(passkeys > 0 ? ["passkey"] : []),
		...(user.totpEnabled && user.totpSecret ? ["totp"] : []),
		...(user.totpEnabled && recoveryCodes > 0 ? ["recovery"] : []),
	];
	return methods.length ? methods : null;
}

export type OidcStepUpPolicy = "allowed" | "code" | "refused";

/**
 * Whether a provider re-authentication can stand in for the password step-up, mirroring its rules:
 * - an account whose password sign-ins require a second factor must add an authenticator code, unless
 *   `OIDC_TRUST_MFA` makes the provider's sign-in count as that factor;
 * - turning the authenticator off always needs one of its codes;
 * - when a code is needed but the account has no authenticator (passkey-only second factor), the
 *   passkey step-up is the way, so this one is refused.
 */
export function oidcStepUpPolicy(config: Pick<OidcConfig, "trustMfa">, user: Pick<User, "requireSecondFactor" | "totpEnabled" | "totpSecret">, action: StepUpAction): OidcStepUpPolicy {
	const needsCode = (user.requireSecondFactor && !config.trustMfa) || (action === "mfa.disable" && user.totpEnabled);
	if (!needsCode) return "allowed";
	return user.totpEnabled && user.totpSecret ? "code" : "refused";
}
