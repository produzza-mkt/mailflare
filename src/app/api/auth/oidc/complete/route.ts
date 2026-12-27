import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { users } from "@/db/schema";
import { allowLoginAttempt } from "@/lib/auth/rate-limit";
import { isForeignBrowserRequest } from "@/lib/auth/origin";
import { completeLogin } from "@/lib/auth/login-response";
import { authError } from "@/lib/http/auth-error";
import { readJsonBody } from "@/lib/http/request";
import { getOidcConfig } from "@/lib/auth/oidc/config";
import { consumeTicket, readOidcBindings, removeOidcBinding } from "@/lib/auth/oidc/attempts";
import { notFound } from "@/lib/auth/oidc/http";

export const dynamic = "force-dynamic";

/** Redeems the single-use ticket from the URL fragment for a session, as every other sign-in answers. */
export async function POST(request: Request) {
	const env = getEnv();
	if (!getOidcConfig(env)) return notFound();
	if (!(await allowLoginAttempt(env, request))) {
		console.warn("OIDC sign-in refused: rate_limited");
		return authError("rate_limited", 429, { "Retry-After": "60" });
	}
	if (isForeignBrowserRequest(request)) return authError("verification_failed", 403);
	let body: { ticket?: unknown } | null;
	try {
		body = await readJsonBody<{ ticket?: unknown } | null>(request, 4 * 1024);
	} catch {
		return authError("invalid_request", 400);
	}
	const ticket = body?.ticket;
	if (typeof ticket !== "string" || ticket.length < 8 || ticket.length > 200) return authError("invalid_request", 400);

	const claimed = await consumeTicket(env, { ticket, bindings: readOidcBindings(request) });
	if (!claimed) return authError("oidc_failed", 401);

	// Re-checked here: the account may have been disabled or deleted since the callback.
	const [user] = await getDb(env).select().from(users).where(eq(users.id, claimed.userId)).limit(1);
	if (!user || user.disabled || user.deletedAt) return authError("account_disabled", 403);

	const response = await completeLogin(env, request, user.id, { activity: "auth.oidc_login", body: { method: "oidc" } });
	removeOidcBinding(response.headers, request, claimed.binding);
	return response;
}
