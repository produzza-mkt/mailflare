import { NextResponse } from "next/server";
import { z } from "zod";
import { getEnv } from "@/lib/cloudflare";
import { requireUser } from "@/lib/auth/cookies";
import { canManageDomains } from "@/lib/auth/admin";
import { hasValidSessionMutationOrigin } from "@/lib/auth/origin";
import { getDomainForUser } from "@/lib/domains/service";
import { FallbackError, getFallbackView, setFallbackProvider } from "@/lib/email/outbound-failover";

type Params = { params: Promise<{ id: string }> };

const schema = z.object({ provider: z.enum(["resend", "ses"]).nullable() });

/**
 * Fork (docs/outbound-delivery.md): the domain's optional secondary sending provider. GET shows it and, for each
 * provider that could take the role, the DNS records it needs and whether it confirms them; PUT enables one (refused
 * until that provider verifies the domain) or removes it with `{ provider: null }`.
 */
export async function GET(request: Request, { params }: Params) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	if (!canManageDomains(user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	const domain = await getDomainForUser(env, user.id, id);
	if (!domain) return NextResponse.json({ error: "Not found" }, { status: 404 });
	return NextResponse.json(await getFallbackView(env, domain));
}

export async function PUT(request: Request, { params }: Params) {
	const { id } = await params;
	const env = getEnv();
	const user = await requireUser(env, request);
	if (!canManageDomains(user)) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
	if (!hasValidSessionMutationOrigin(request)) return NextResponse.json({ error: "Invalid origin" }, { status: 403 });
	const domain = await getDomainForUser(env, user.id, id);
	if (!domain) return NextResponse.json({ error: "Not found" }, { status: 404 });
	const parsed = schema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "A secondary provider must be resend, ses or null" }, { status: 400 });
	try {
		return NextResponse.json(await setFallbackProvider(env, domain, parsed.data.provider));
	} catch (error) {
		if (error instanceof FallbackError) return NextResponse.json({ error: error.message }, { status: 400 });
		throw error;
	}
}
