import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getDb } from "@/db";
import { oidcIdentities, oidcRefreshTokens } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { canManageUsers, isPrimaryAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { readJsonBody } from "@/lib/http/request";
import { createAuditLog } from "@/lib/mailboxes/audit";
import { isOidcEnabled, readOffboardingSettings } from "@/lib/auth/oidc/config";
import { listOidcIdentities } from "@/lib/auth/oidc/offboarding";

/**
 * Fork (docs/sso-oidc.md, "Offboarding"): the provider identity each account is bound to and the state of its access
 * check, for the tenant's account administrators. The suspensions and reinstatements themselves are in the audit log
 * (`auth.oidc_*` actions) with their reason and time.
 *
 * POST `{ userId, action: "unbind" }` (primary admin only) forgets an account's binding, for a move to another
 * provider: its next provider sign-in binds it again by verified email. A suspended account stays disabled.
 */

const NO_STORE = { "Cache-Control": "no-store" };
const actionSchema = z.object({ userId: z.string().min(1).max(191), action: z.literal("unbind") });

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
	}, { headers: NO_STORE });
}

export async function POST(request: Request) {
	const env = getEnv();
	const auth = await requireSessionUser(env, request);
	if (auth.error) return auth.error;
	if (!isPrimaryAdmin(auth.user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	const parsed = actionSchema.safeParse(await readJsonBody(request, 4096).catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Invalid request" }, { status: 400 });
	const db = getDb(env);
	const [identity] = await db.select().from(oidcIdentities).where(eq(oidcIdentities.userId, parsed.data.userId)).limit(1);
	if (!identity) return NextResponse.json({ error: "Not found" }, { status: 404 });
	await db.delete(oidcRefreshTokens).where(eq(oidcRefreshTokens.userId, identity.userId));
	await db.delete(oidcIdentities).where(eq(oidcIdentities.userId, identity.userId));
	await createAuditLog(env, { actorUserId: auth.user.id, targetUserId: identity.userId, action: "auth.oidc_unbound", metadata: { issuer: identity.issuer, state: identity.state } });
	return NextResponse.json({ ok: true }, { headers: NO_STORE });
}
