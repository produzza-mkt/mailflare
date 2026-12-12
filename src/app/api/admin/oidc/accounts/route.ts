import { NextResponse } from "next/server";
import { aliasedTable, desc, eq, like } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { auditLogs, oidcIdentities, oidcRefreshTokens, users } from "@/db/schema";
import { parseLimit } from "@/lib/api/query-params";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { canManageUsers, isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { readJsonBody } from "@/lib/http/request";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { isOidcEnabled, readOffboardingSettings, readOidcConfig } from "@/lib/auth/oidc/config";
import { bindIdentity, findIdentityBySubject, getIdentity } from "@/lib/auth/oidc/identities";
import { getSessionTokenFromRequestHeaders } from "@/lib/auth/session";
import { consumeStepUpGrant } from "@/lib/auth/webauthn/grants";
import { authError } from "@/lib/http/auth-error";
import { listOidcIdentities, listUncoveredAccounts } from "@/lib/auth/oidc/offboarding";

/**
 * Fork (docs/sso-oidc.md, "Offboarding"): the provider identity each account is bound to and the state of its access
 * check, for the tenant's account administrators. The suspensions and reinstatements themselves are in the audit log
 * (`auth.oidc_*` actions) with their reason and time.
 *
 * POST (primary admin only):
 * - `{ userId, action: "unbind" }` forgets an account's binding, for a move to another provider. Its next provider
 *   sign-in binds it again under the usual rules (docs/sso-oidc.md, "Binding"): an account with a password confirms
 *   it, an admin without one, or an account nobody knows the password of (an auto-provisioned one), needs the
 *   pre-binding below. A suspended account stays disabled.
 * - `{ userId, action: "bind", subject, issuer?, stepUpToken }` pre-binds an account that is not bound yet to a
 *   provider identity (fork, rc2 L3): the `sub` the provider gives that person, under the configured issuer. Needs a
 *   step-up (`admin.oidc_bind`, bound to the target account). This is how an admin who never signed in, or an
 *   account without a usable password, gets SSO without trusting the email the provider asserts.
 */

const NO_STORE = { "Cache-Control": "no-store" };
const actionSchema = z.discriminatedUnion("action", [
	z.object({ userId: z.string().min(1).max(191), action: z.literal("unbind") }),
	z.object({
		userId: z.string().min(1).max(191),
		action: z.literal("bind"),
		subject: z.string().trim().min(1).max(191),
		issuer: z.string().trim().min(1).max(191).optional(),
		stepUpToken: z.string().min(8).max(200).optional(),
	}),
]);

export async function GET(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!canManageUsers(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	const settings = readOffboardingSettings(env);
	const rows = await listOidcIdentities(env);
	return NextResponse.json({
		oidc: isOidcEnabled(env),
		offboarding: settings.enabled ? { checkIntervalMinutes: settings.checkIntervalMinutes, graceMinutes: settings.graceMinutes, maxPerHour: settings.maxPerHour, autoReinstate: settings.autoReinstate, includesPrimaryAdmin: settings.includePrimaryAdmin } : null,
		accounts: rows.map((row) => ({ ...row, monitored: (row.state === "active" || row.state === "suspect") && !!row.hasRefreshToken && (!row.isPrimaryAdmin || settings.includePrimaryAdmin), hasRefreshToken: !!row.hasRefreshToken })),
		// rc2 A2: active accounts offboarding does not reach (a deactivation at the provider leaves them working). With
		// offboarding off that is every active account (rc2 F1, reason `offboarding_disabled`); without OIDC, none.
		uncovered: isOidcEnabled(env) ? await listUncoveredAccounts(env) : null,
		events: await recentOidcEvents(env, parseLimit(new URL(request.url).searchParams.get("events"), 100, 200)),
	}, { headers: NO_STORE });
}

/** The offboarding audit trail (`auth.oidc_*`), newest first: the admin audit page lists sign-ins and sign-outs only. */
async function recentOidcEvents(env: CloudflareEnv, limit: number) {
	const actors = aliasedTable(users, "oidc_event_actors");
	return getDb(env)
		.select({ id: auditLogs.id, action: auditLogs.action, metadata: auditLogs.metadata, createdAt: auditLogs.createdAt, targetUserId: auditLogs.targetUserId, targetEmail: users.email, actorEmail: actors.email })
		.from(auditLogs)
		.leftJoin(users, eq(users.id, auditLogs.targetUserId))
		.leftJoin(actors, eq(actors.id, auditLogs.actorUserId))
		.where(like(auditLogs.action, "auth.oidc_%"))
		.orderBy(desc(auditLogs.createdAt))
		.limit(limit);
}

export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!isPrimaryAdmin(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	const parsed = actionSchema.safeParse(await readJsonBody(request, 4096).catch(() => null));
	if (!parsed.success) {
		const badSubject = parsed.error.issues.some((issue) => issue.path[0] === "subject");
		return NextResponse.json({ error: "Invalid request", code: badSubject ? "invalid_subject" : "invalid_request" }, { status: 400 });
	}
	const db = getDb(env);
	if (parsed.data.action === "bind") return preBind(env, request, auth.user, parsed.data);
	const [identity] = await db.select().from(oidcIdentities).where(eq(oidcIdentities.userId, parsed.data.userId)).limit(1);
	if (!identity) return NextResponse.json({ error: "Not found" }, { status: 404 });
	await db.delete(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, identity.userId));
	await db.delete(oidcIdentities).where(eq(oidcIdentities.userId, identity.userId));
	await createAuditLog(env, { actorUserId: auth.user.id, targetUserId: identity.userId, action: "auth.oidc_unbound", metadata: { issuer: identity.issuer, state: identity.state } });
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}

/**
 * Pre-binding by the operator (see the header comment). Checks before the step-up, so a refused request keeps the grant.
 * Every refusal carries a machine `code` for the admin page; a refused step-up is the usual `verification_failed`.
 */
async function preBind(env: CloudflareEnv, request: Request, actor: { id: string }, input: { userId: string; subject: string; issuer?: string; stepUpToken?: string }) {
	const config = readOidcConfig(env);
	if (!config) return bindRefusal("Single sign-on is not configured", "sso_not_configured", 409);
	if (input.issuer !== undefined && input.issuer !== config.issuer) return bindRefusal("Only the configured issuer can be bound", "invalid_issuer", 400);
	const db = getDb({ DB: env.DB_PRIMARY ?? env.DB } as CloudflareEnv);
	const [target] = await db.select({ id: users.id, deletedAt: users.deletedAt }).from(users).where(eq(users.id, input.userId)).limit(1);
	if (!target || target.deletedAt) return bindRefusal("Not found", "account_not_found", 404);
	if (await getIdentity(env, target.id)) return bindRefusal("The account is already bound; unbind it first", "already_linked", 409);
	if (await findIdentityBySubject(env, config.issuer, input.subject)) return bindRefusal("This provider identity is bound to another account", "subject_taken", 409);
	const sessionToken = getSessionTokenFromRequestHeaders(request);
	if (!input.stepUpToken || !sessionToken || !(await consumeStepUpGrant(env, { token: input.stepUpToken, userId: actor.id, sessionToken, action: "admin.oidc_bind", targetUserId: target.id }))) {
		return authError("verification_failed", 401);
	}
	if (!(await bindIdentity(env, target.id, config.issuer, input.subject))) return bindRefusal("The account or the provider identity was bound in the meantime", "bind_conflict", 409);
	// No refresh token yet: the account is checked once the person signs in through the provider.
	await getDb(env).update(oidcIdentities).set({ state: "unmonitored", lastSignInAt: null, lastOkAt: null }).where(eq(oidcIdentities.userId, target.id));
	await createAuditLog(env, { actorUserId: actor.id, targetUserId: target.id, action: "auth.oidc_bound", metadata: { issuer: config.issuer, subject: input.subject, by: "admin" } });
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}


type BindRefusalCode = "sso_not_configured" | "invalid_issuer" | "account_not_found" | "already_linked" | "subject_taken" | "bind_conflict";

function bindRefusal(error: string, code: BindRefusalCode, status: number) {
	return NextResponse.json({ error, code }, { status, headers: NO_STORE });
}
