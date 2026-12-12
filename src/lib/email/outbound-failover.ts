import { and, eq, isNull, lt, or } from "drizzle-orm";
import { getDb } from "@/db";
import { domainSendingFallback, domains, outboundBreaker } from "@/db/schema";
import { requireAwsConfig } from "@/lib/aws/config";
import { getSesSendingView } from "@/lib/aws/ses-sending";
import { getEmailAddress } from "@/lib/email/address";
import { getResendClient } from "@/lib/email/outbound-provider";
import type { OutboundProviderConfig } from "@/lib/email/outbound-provider-types";
import type { ProviderOutcome } from "@/lib/email/outbound-outcome";
import { getResendDomainView } from "@/lib/domains/resend-domain";
import type { DomainRow } from "@/lib/domains/types";

/*
 * Fork (docs/outbound-delivery.md): an optional secondary provider per domain, and a circuit breaker per provider.
 *
 * - Failover happens only after the primary certainly did not take the message (a temporary outcome: quota, rate,
 *   5xx, connection refused, credentials). Never after an ambiguous one, and never for a job that once had an
 *   ambiguous attempt: that job stays on the provider that may hold it (its idempotency key).
 * - A failing primary is kept out (the breaker opens) for a cooling period: until a quota resets when the provider
 *   says so, 15 minutes for an account problem, `Retry-After` or a minute for a rate limit, 2 minutes doubling to
 *   30 for an outage. Then one message at a time probes it; a success closes the breaker.
 * - The breaker lives in the tenant's database, so one tenant's outage never steers another tenant's mail.
 */

/** Providers a domain may fall back to: they report the domain's DNS state, so enabling one can be checked. */
export const FALLBACK_PROVIDERS = ["resend", "ses"] as const;
export type FallbackProvider = (typeof FALLBACK_PROVIDERS)[number];
const FAILURES_TO_OPEN = 3;
/** Failures count towards opening the breaker only when they are this close together (fork rc2, B10). */
const FAILURE_WINDOW_MS = 10 * 60_000;
const PROBE_MS = 3 * 60_000;

type Db = ReturnType<typeof getDb>;
type TemporaryOutcome = Extract<ProviderOutcome, { kind: "temporary" }>;

async function configFor(env: CloudflareEnv, provider: string): Promise<OutboundProviderConfig | null> {
	try {
		if (provider === "resend") return { provider: "resend", apiKey: (await getResendClient(env)).apiKey };
		if (provider === "ses") return { provider: "ses", config: await requireAwsConfig(env) };
	} catch {
		// Credentials removed since the fallback was enabled: no fallback.
	}
	return null;
}

/** The secondary provider of the sender's domain, ready to send; null when there is none or it cannot send. */
export async function getFallbackConfig(env: CloudflareEnv, fromAddress: string, primary: string): Promise<OutboundProviderConfig | null> {
	const hostname = getEmailAddress(fromAddress).split("@")[1]?.toLowerCase();
	if (!hostname) return null;
	const [row] = await getDb(env)
		.select({ provider: domainSendingFallback.provider })
		.from(domainSendingFallback)
		.innerJoin(domains, eq(domains.id, domainSendingFallback.domainId))
		.where(eq(domains.hostname, hostname))
		.limit(1);
	if (!row || row.provider === primary) return null;
	return configFor(env, row.provider);
}

type BreakerRow = typeof outboundBreaker.$inferSelect;

async function breakerOf(db: Db, provider: string): Promise<BreakerRow | null> {
	const [row] = await db.select().from(outboundBreaker).where(eq(outboundBreaker.provider, provider)).limit(1);
	return row ?? null;
}

const isOpen = (row: BreakerRow | null, now: number) => !!row?.openUntil && row.openUntil.getTime() > now;

/** Takes the single probe slot of a provider whose cooling period is over. */
async function claimProbe(db: Db, provider: string, now: number): Promise<boolean> {
	const claimed = await db.update(outboundBreaker)
		.set({ probeUntil: new Date(now + PROBE_MS), updatedAt: new Date(now) })
		.where(and(eq(outboundBreaker.provider, provider), lt(outboundBreaker.openUntil, new Date(now + 1)), or(isNull(outboundBreaker.probeUntil), lt(outboundBreaker.probeUntil, new Date(now)))))
		.returning({ provider: outboundBreaker.provider });
	return claimed.length > 0;
}

/**
 * The providers to try for one attempt, in order. `pinned` is the provider of an earlier ambiguous attempt: the job
 * stays there.
 */
export async function chooseProviders(env: CloudflareEnv, primary: OutboundProviderConfig, fallback: OutboundProviderConfig | null, pinned: string | null, now = Date.now()): Promise<OutboundProviderConfig[]> {
	if (pinned) {
		if (fallback && pinned === fallback.provider) return [fallback];
		return [primary];
	}
	if (!fallback) return [primary];
	const db = getDb(env);
	const [primaryBreaker, fallbackBreaker] = await Promise.all([breakerOf(db, primary.provider), breakerOf(db, fallback.provider)]);
	const fallbackUsable = !isOpen(fallbackBreaker, now);
	if (!primaryBreaker?.openUntil) return fallbackUsable ? [primary, fallback] : [primary];
	if (isOpen(primaryBreaker, now)) return fallbackUsable ? [fallback] : [primary];
	// Cooling over: one message probes the primary, the others keep using the secondary meanwhile.
	if (await claimProbe(db, primary.provider, now)) return fallbackUsable ? [primary, fallback] : [primary];
	return fallbackUsable ? [fallback] : [primary];
}

export async function noteBreakerSuccess(env: CloudflareEnv, provider: string, now = Date.now()): Promise<void> {
	const db = getDb(env);
	const row = await breakerOf(db, provider);
	if (!row || (row.failures === 0 && !row.openUntil)) return;
	await db.update(outboundBreaker)
		.set({ failures: 0, opens: 0, openUntil: null, probeUntil: null, lastError: null, updatedAt: new Date(now) })
		.where(eq(outboundBreaker.provider, provider));
}

/** How long a provider stays out after this failure (see the module comment). */
export function coolingMs(outcome: TemporaryOutcome, opens: number, now: number): number {
	const after = outcome.retryAfterMs ?? 0;
	if (outcome.scope === "quota") return Math.max(after, outcome.resetAt ? outcome.resetAt - now : 60 * 60_000);
	if (outcome.scope === "account") return Math.max(after, 15 * 60_000);
	if (outcome.scope === "rate") return Math.max(after, 60_000);
	return Math.max(after, Math.min(30 * 60_000, 2 * 60_000 * 2 ** Math.max(0, opens)));
}

export async function noteBreakerFailure(env: CloudflareEnv, provider: string, outcome: TemporaryOutcome, now = Date.now()): Promise<void> {
	// A refusal about one message's recipient (greylisting) is not the provider failing.
	if (outcome.scope === "message") return;
	const db = getDb(env);
	const row = await breakerOf(db, provider);
	// Failures older than the window have aged out, unless the breaker is open (a failed probe reopens it at once).
	const aged = !row?.openUntil && !!row && now - row.updatedAt.getTime() > FAILURE_WINDOW_MS;
	const failures = (aged ? 0 : (row?.failures ?? 0)) + 1;
	// A quota or account refusal concerns every message; a failed probe reopens at once.
	const probing = !!row?.openUntil;
	const opens = failures >= FAILURES_TO_OPEN || outcome.scope === "quota" || outcome.scope === "account" || probing;
	const set = {
		failures,
		opens: opens ? (row?.opens ?? 0) + 1 : (row?.opens ?? 0),
		openUntil: opens ? new Date(now + coolingMs(outcome, row?.opens ?? 0, now)) : (row?.openUntil ?? null),
		probeUntil: null,
		lastError: outcome.reason.slice(0, 500),
		updatedAt: new Date(now),
	};
	await db.insert(outboundBreaker).values({ provider, ...set }).onConflictDoUpdate({ target: outboundBreaker.provider, set });
	if (opens) console.warn(`Outbound provider ${provider} kept out until ${set.openUntil?.toISOString()}: ${set.lastError}`);
}

// ---- managing a domain's secondary provider ----

export type FallbackCandidateView = {
	provider: FallbackProvider;
	/** The provider has credentials in this install. */
	configured: boolean;
	/** The provider confirms the domain's DNS (its own DKIM and return-path records). */
	verified: boolean;
	status: string;
	records: { type: string; name: string; value: string; status?: string }[];
	error?: string;
};
export type FallbackView = { primary: string; fallback: { provider: string; verifiedAt: string } | null; candidates: FallbackCandidateView[] };

async function candidateView(env: CloudflareEnv, domain: DomainRow, provider: FallbackProvider): Promise<FallbackCandidateView> {
	const base = { provider, configured: false, verified: false, status: "not_configured", records: [] as FallbackCandidateView["records"] };
	if (!(await configFor(env, provider))) return base;
	try {
		if (provider === "resend") {
			const view = await getResendDomainView(env, domain);
			return { ...base, configured: true, verified: view.status === "verified", status: view.status, records: view.records.map((record) => ({ type: record.type, name: record.name, value: record.value, status: record.status })) };
		}
		const view = await getSesSendingView(env, domain);
		return { ...base, configured: true, verified: view.verified && view.dkimStatus === "SUCCESS", status: view.registered ? view.dkimStatus : "not_registered", records: view.records };
	} catch (error) {
		return { ...base, configured: true, status: "unknown", error: error instanceof Error ? error.message : "The provider could not be reached" };
	}
}

/** The domain's secondary provider, and for each possible one the DNS records it needs and whether they verify. */
export async function getFallbackView(env: CloudflareEnv, domain: DomainRow): Promise<FallbackView> {
	const [row] = await getDb(env).select().from(domainSendingFallback).where(eq(domainSendingFallback.domainId, domain.id)).limit(1);
	const candidates = await Promise.all(FALLBACK_PROVIDERS.filter((provider) => provider !== domain.sendingProvider).map((provider) => candidateView(env, domain, provider)));
	return { primary: domain.sendingProvider, fallback: row ? { provider: row.provider, verifiedAt: row.verifiedAt.toISOString() } : null, candidates };
}

export class FallbackError extends Error {}

/** Enables (after checking the provider confirms the domain's DNS) or removes (null) the domain's secondary provider. */
export async function setFallbackProvider(env: CloudflareEnv, domain: DomainRow, provider: string | null): Promise<FallbackView> {
	const db = getDb(env);
	if (provider === null) {
		await db.delete(domainSendingFallback).where(eq(domainSendingFallback.domainId, domain.id));
		return getFallbackView(env, domain);
	}
	if (!(FALLBACK_PROVIDERS as readonly string[]).includes(provider)) throw new FallbackError("A secondary provider must be Resend or Amazon SES");
	if (domain.sendingProvider === "none") throw new FallbackError("Choose a primary sending provider first");
	if (provider === domain.sendingProvider) throw new FallbackError("The secondary provider must differ from the primary one");
	const view = await candidateView(env, domain, provider as FallbackProvider);
	if (!view.configured) throw new FallbackError(`${provider === "ses" ? "Amazon SES" : "Resend"} has no credentials in this install`);
	if (!view.verified) throw new FallbackError(`${provider === "ses" ? "Amazon SES" : "Resend"} has not verified this domain's DNS records yet (${view.status}). Publish its records first.`);
	const now = new Date();
	const set = { provider, verifiedAt: now, updatedAt: now };
	await db.insert(domainSendingFallback).values({ domainId: domain.id, ...set }).onConflictDoUpdate({ target: domainSendingFallback.domainId, set });
	return getFallbackView(env, domain);
}
