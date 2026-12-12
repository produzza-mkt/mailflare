import { and, count, eq, gte } from "drizzle-orm";
import { getDb } from "@/db";
import { outboundDelivery } from "@/db/schema";
import { getEnv } from "@/lib/cloudflare";
import { requireSessionUser } from "@/lib/api/auth";
import { isAdmin } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { acknowledgeOutboundAlert, readOutboundUsage } from "@/lib/email/outbound-usage";

/**
 * Fork (docs/outbound-delivery.md): outbound usage per provider (today and this month), the providers' quota
 * readings, open quota alerts and the delivery queue (messages retrying, or unconfirmed this week). Admins only.
 */
export async function GET(request: Request) {
	const env = getEnv();
	const session = await requireSessionUser(env, request);
	if (session.error) return session.error;
	if (!isAdmin(session.user)) return Response.json({ error: "Forbidden" }, { status: 403 });
	const db = getDb(env);
	const [retrying] = await db.select({ n: count() }).from(outboundDelivery).where(eq(outboundDelivery.state, "retrying"));
	const [unconfirmed] = await db.select({ n: count() }).from(outboundDelivery)
		.where(and(eq(outboundDelivery.state, "unconfirmed"), gte(outboundDelivery.updatedAt, new Date(Date.now() - 7 * 24 * 60 * 60_000))));
	return Response.json({ ...(await readOutboundUsage(env)), queue: { retrying: retrying?.n ?? 0, unconfirmedThisWeek: unconfirmed?.n ?? 0 } }, { headers: { "Cache-Control": "no-store" } });
}

/** `{ "acknowledge": "<alert id>" }` dismisses one alert for every admin. */
export async function POST(request: Request) {
	const env = getEnv();
	// Before the session lookup: getCurrentUser already turns a cross-origin cookie mutation into a 401, so after it this
	// check would never be reached.
	if (!hasValidSessionMutationOrigin(request)) return Response.json({ error: "Invalid origin" }, { status: 403 });
	const session = await requireSessionUser(env, request);
	if (session.error) return session.error;
	if (!isAdmin(session.user)) return Response.json({ error: "Forbidden" }, { status: 403 });
	const body = (await request.json().catch(() => null)) as { acknowledge?: unknown } | null;
	if (typeof body?.acknowledge !== "string" || body.acknowledge.length > 300) return Response.json({ error: "Invalid request" }, { status: 400 });
	return Response.json({ acknowledged: await acknowledgeOutboundAlert(env, body.acknowledge) });
}
