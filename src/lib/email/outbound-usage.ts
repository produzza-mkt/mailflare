import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { getDb } from "@/db";
import { domains, outboundAlerts, outboundQuota, outboundUsage, users } from "@/db/schema";
import { awsJson } from "@/lib/aws/client";
import { getAwsConfig } from "@/lib/aws/config";
import { dispatchWebhooks } from "@/lib/email/webhooks";
import { getResendClient } from "@/lib/email/outbound-provider";
import type { ProviderOutcome } from "@/lib/email/outbound-outcome";

/*
 * Fork (docs/outbound-delivery.md): outbound usage per provider (messages and recipients, per UTC day and month),
 * reconciled with what the provider reports about its quota, and alerts at configurable thresholds.
 *
 * Alerts go through channels that do not depend on the provider that is running out: a notice for admins in the app
 * (outbound_alerts, GET /api/admin/outbound), an `outbound.quota` webhook to admins and a log line. Each threshold is
 * raised once per provider, quota scope and period (the alert id is that tuple, inserted at most once).
 */

export const DEFAULT_ALERT_THRESHOLDS = [80, 100];
/** Provider quota readings are refreshed this often by the scheduled reconcile. */
const RECONCILE_EVERY_MS = 30 * 60_000;

type Scope = "daily" | "monthly" | "account" | "tenant";

/** OUTBOUND_QUOTA_ALERTS: percentages, comma separated (default "80,100"); "off" disables alerts. */
export function alertThresholds(env: CloudflareEnv): number[] {
	const raw = (env as unknown as Record<string, string | undefined>).OUTBOUND_QUOTA_ALERTS?.trim();
	if (!raw) return DEFAULT_ALERT_THRESHOLDS;
	if (raw.toLowerCase() === "off") return [];
	const values = raw.split(",").map((part) => Number(part.trim())).filter((value) => Number.isFinite(value) && value > 0 && value <= 1000);
	return values.length ? [...new Set(values.map(Math.round))].sort((a, b) => a - b) : DEFAULT_ALERT_THRESHOLDS;
}

export const dayPeriod = (ms: number) => `d:${new Date(ms).toISOString().slice(0, 10)}`;
export const monthPeriod = (ms: number) => `m:${new Date(ms).toISOString().slice(0, 7)}`;
/** SES counts every recipient against its quota; the others count messages. */
const unitOf = (provider: string) => (provider === "ses" ? "recipients" : "messages");

/** Counts one accepted message. Never throws: counting must not fail a send. */
export async function recordUsage(env: CloudflareEnv, provider: string, recipients: number, now = Date.now()): Promise<void> {
	try {
		const db = getDb(env);
		for (const period of [dayPeriod(now), monthPeriod(now)]) {
			await db.insert(outboundUsage)
				.values({ id: `${period}|${provider}`, period, provider, messages: 1, recipients, updatedAt: new Date(now) })
				.onConflictDoUpdate({
					target: outboundUsage.id,
					set: { messages: sql`${outboundUsage.messages} + 1`, recipients: sql`${outboundUsage.recipients} + ${recipients}`, updatedAt: new Date(now) },
				});
		}
		await checkThresholds(env, provider, now);
	} catch (error) {
		console.error("Outbound usage not recorded", error);
	}
}

type QuotaPatch = Partial<Omit<typeof outboundQuota.$inferInsert, "provider">>;

async function saveQuota(env: CloudflareEnv, provider: string, patch: QuotaPatch, now: number): Promise<void> {
	const set = { ...patch, observedAt: new Date(now) };
	await getDb(env).insert(outboundQuota).values({ provider, ...set }).onConflictDoUpdate({ target: outboundQuota.provider, set });
}

const intHeader = (headers: Headers, name: string) => {
	const value = Number(headers.get(name));
	return headers.has(name) && Number.isFinite(value) ? Math.round(value) : undefined;
};

/** Resend's quota headers on an accepted send: the used daily (free plan) and monthly counts. */
export async function noteResendQuotaHeaders(env: CloudflareEnv, headers: Headers, now = Date.now()): Promise<void> {
	const dailyUsed = intHeader(headers, "x-resend-daily-quota");
	const monthlyUsed = intHeader(headers, "x-resend-monthly-quota");
	if (dailyUsed === undefined && monthlyUsed === undefined) return;
	try {
		await saveQuota(env, "resend", { ...(dailyUsed !== undefined ? { dailyUsed } : {}), ...(monthlyUsed !== undefined ? { monthlyUsed } : {}), source: "headers" }, now);
		await checkThresholds(env, "resend", now);
	} catch (error) {
		console.error("Resend quota headers not recorded", error);
	}
}

/** What a failed attempt says about the quota: a refusal for quota is 100 % of it, whatever the counters say. */
export async function noteAttemptOutcome(env: CloudflareEnv, provider: string, outcome: ProviderOutcome, now = Date.now()): Promise<void> {
	if (outcome.kind !== "temporary" || outcome.scope !== "quota") return;
	const scope: Scope = outcome.code === "monthly_quota_exceeded" ? "monthly" : "daily";
	try {
		await saveQuota(env, provider, { exhaustedUntil: outcome.resetAt ? new Date(outcome.resetAt) : new Date(now + 60 * 60_000) }, now);
		await raiseAlert(env, { provider, scope, period: scope === "daily" ? dayPeriod(now) : monthPeriod(now), threshold: 100, used: null, limit: null, reason: outcome.reason }, now);
	} catch (error) {
		console.error("Outbound quota exhaustion not recorded", error);
	}
}

async function usageFor(env: CloudflareEnv, provider: string, now: number) {
	const rows = await getDb(env).select().from(outboundUsage)
		.where(and(eq(outboundUsage.provider, provider), inArray(outboundUsage.period, [dayPeriod(now), monthPeriod(now)])));
	const day = rows.find((row) => row.period === dayPeriod(now));
	const month = rows.find((row) => row.period === monthPeriod(now));
	return {
		day: { messages: day?.messages ?? 0, recipients: day?.recipients ?? 0 },
		month: { messages: month?.messages ?? 0, recipients: month?.recipients ?? 0 },
	};
}

/** Raises every threshold the provider's daily or monthly use has reached and that was not raised this period. */
export async function checkThresholds(env: CloudflareEnv, provider: string, now = Date.now()): Promise<void> {
	const thresholds = alertThresholds(env);
	if (!thresholds.length) return;
	const [quota] = await getDb(env).select().from(outboundQuota).where(eq(outboundQuota.provider, provider)).limit(1);
	if (!quota) return;
	const usage = await usageFor(env, provider, now);
	const unit = unitOf(provider);
	const scopes: { scope: Scope; limit: number | null; used: number; period: string }[] = [
		{ scope: "daily", limit: quota.dailyLimit, used: Math.max(usage.day[unit], quota.dailyUsed ?? 0), period: dayPeriod(now) },
		{ scope: "monthly", limit: quota.monthlyLimit, used: Math.max(usage.month[unit], quota.monthlyUsed ?? 0), period: monthPeriod(now) },
	];
	for (const { scope, limit, used, period } of scopes) {
		if (!limit || limit <= 0) continue;
		const percent = (used / limit) * 100;
		for (const threshold of thresholds) {
			if (percent >= threshold) await raiseAlert(env, { provider, scope, period, threshold, used, limit, reason: null }, now);
		}
	}
}

export type AlertInput = { provider: string; scope: Scope; period: string; threshold: number; used: number | null; limit: number | null; reason: string | null };

/** Inserts the alert once; only the insert that created it notifies. */
async function raiseAlert(env: CloudflareEnv, alert: AlertInput, now: number): Promise<boolean> {
	if (!alertThresholds(env).length) return false;
	const text = alert.reason
		? `${alert.provider} refused mail for its ${alert.scope} quota: ${alert.reason}`
		: `${alert.provider} ${alert.scope} quota at ${alert.threshold}% (${alert.used} of ${alert.limit})`;
	return recordOutboundAlert(env, alert, now, `Outbound quota alert: ${text}`);
}

/**
 * Records an outbound alert once per id (provider, scope, period, threshold) and, the first time only, logs it and
 * sends the `outbound.quota` webhook to every admin. Also used by the sending ceiling (provider "ceiling").
 */
export async function recordOutboundAlert(env: CloudflareEnv, alert: AlertInput, now: number, logLine: string): Promise<boolean> {
	const db = getDb(env);
	const id = `${alert.provider}:${alert.scope}:${alert.period}:${alert.threshold}`;
	const detail = { used: alert.used, limit: alert.limit, reason: alert.reason };
	const inserted = await db.insert(outboundAlerts)
		.values({ id, provider: alert.provider, scope: alert.scope, period: alert.period, threshold: alert.threshold, detail: JSON.stringify(detail), createdAt: new Date(now) })
		.onConflictDoNothing()
		.returning({ id: outboundAlerts.id });
	if (!inserted.length) return false;
	console.warn(logLine);
	const admins = await db.select({ id: users.id }).from(users).where(and(eq(users.role, "admin"), eq(users.disabled, false)));
	for (const admin of admins) {
		await dispatchWebhooks(env, admin.id, "outbound.quota", { id, provider: alert.provider, scope: alert.scope, period: alert.period, threshold: alert.threshold, ...detail })
			.catch((error) => console.error("Outbound quota webhook failed", error));
	}
	return true;
}

/** Asks the providers in use for their quota (Resend `GET /usage`, SES `GetAccount`), at most every half hour. */
export async function reconcileQuotas(env: CloudflareEnv, providers: string[], now = Date.now()): Promise<void> {
	const db = getDb(env);
	for (const provider of providers) {
		const [known] = await db.select().from(outboundQuota).where(eq(outboundQuota.provider, provider)).limit(1);
		if (known?.source === "api" && now - known.observedAt.getTime() < RECONCILE_EVERY_MS) continue;
		try {
			if (provider === "resend") await reconcileResend(env, now);
			if (provider === "ses") await reconcileSes(env, now);
			await checkThresholds(env, provider, now);
		} catch (error) {
			console.error(`Outbound quota of ${provider} not read`, error instanceof Error ? error.message : error);
		}
	}
}

type ResendUsage = { emails?: { daily?: { used?: number; limit?: number | null }; monthly?: { used?: number; limit?: number | null } } };

async function reconcileResend(env: CloudflareEnv, now: number): Promise<void> {
	const client = await getResendClient(env);
	const response = await fetch(`${client.baseUrl}/usage`, { headers: { Authorization: `Bearer ${client.apiKey}` }, signal: AbortSignal.timeout(30_000) });
	// A sending-only key may not read usage (401/403): the quota headers on sends still count.
	if (!response.ok) return;
	const usage = (await response.json().catch(() => null)) as ResendUsage | null;
	const daily = usage?.emails?.daily;
	const monthly = usage?.emails?.monthly;
	await saveQuota(env, "resend", {
		dailyLimit: typeof daily?.limit === "number" ? daily.limit : null,
		dailyUsed: typeof daily?.used === "number" ? daily.used : null,
		monthlyLimit: typeof monthly?.limit === "number" ? monthly.limit : null,
		monthlyUsed: typeof monthly?.used === "number" ? monthly.used : null,
		source: "api",
	}, now);
}

type SesAccount = { SendQuota?: { Max24HourSend?: number; SentLast24Hours?: number } };

async function reconcileSes(env: CloudflareEnv, now: number): Promise<void> {
	const config = await getAwsConfig(env);
	if (!config) return;
	const account = await awsJson<SesAccount>({ config, service: "ses", host: `email.${config.region}.amazonaws.com`, path: "/v2/email/account", signal: AbortSignal.timeout(30_000) });
	const max = account.SendQuota?.Max24HourSend;
	await saveQuota(env, "ses", {
		// -1 is unlimited. SES's window is the last 24 hours; it is compared with the UTC day.
		dailyLimit: typeof max === "number" && max >= 0 ? Math.floor(max) : null,
		dailyUsed: typeof account.SendQuota?.SentLast24Hours === "number" ? Math.ceil(account.SendQuota.SentLast24Hours) : null,
		source: "api",
	}, now);
}

export type OutboundAlertView = { id: string; provider: string; scope: string; period: string; threshold: number; detail: unknown; createdAt: string };
export type OutboundUsageView = {
	providers: { provider: string; day: { messages: number; recipients: number }; month: { messages: number; recipients: number }; quota: { dailyLimit: number | null; dailyUsed: number | null; monthlyLimit: number | null; monthlyUsed: number | null; exhaustedUntil: string | null; observedAt: string } | null }[];
	alerts: OutboundAlertView[];
	thresholds: number[];
};

/** Usage of the current day and month per provider, the last quota readings and the open alerts. */
export async function readOutboundUsage(env: CloudflareEnv, now = Date.now()): Promise<OutboundUsageView> {
	const db = getDb(env);
	const rows = await db.select().from(outboundUsage).where(inArray(outboundUsage.period, [dayPeriod(now), monthPeriod(now)]));
	const quotas = await db.select().from(outboundQuota);
	const names = [...new Set([...rows.map((row) => row.provider), ...quotas.map((quota) => quota.provider)])].sort();
	const providers = await Promise.all(names.map(async (provider) => {
		const quota = quotas.find((item) => item.provider === provider);
		return {
			provider,
			...(await usageFor(env, provider, now)),
			quota: quota ? {
				dailyLimit: quota.dailyLimit, dailyUsed: quota.dailyUsed, monthlyLimit: quota.monthlyLimit, monthlyUsed: quota.monthlyUsed,
				exhaustedUntil: quota.exhaustedUntil?.toISOString() ?? null, observedAt: quota.observedAt.toISOString(),
			} : null,
		};
	}));
	const alerts = await db.select().from(outboundAlerts).where(isNull(outboundAlerts.acknowledgedAt)).orderBy(desc(outboundAlerts.createdAt)).limit(50);
	return {
		providers,
		alerts: alerts.map((alert) => ({ id: alert.id, provider: alert.provider, scope: alert.scope, period: alert.period, threshold: alert.threshold, detail: safeJson(alert.detail), createdAt: alert.createdAt.toISOString() })),
		thresholds: alertThresholds(env),
	};
}

function safeJson(value: string): unknown {
	try { return JSON.parse(value); } catch { return null; }
}

export async function acknowledgeOutboundAlert(env: CloudflareEnv, id: string): Promise<boolean> {
	const updated = await getDb(env).update(outboundAlerts).set({ acknowledgedAt: new Date() })
		.where(and(eq(outboundAlerts.id, id), isNull(outboundAlerts.acknowledgedAt)))
		.returning({ id: outboundAlerts.id });
	return updated.length > 0;
}

/** The scheduled reconcile: the providers some domain sends through (throttled per provider inside). */
export async function runQuotaReconcile(env: CloudflareEnv, now = new Date()): Promise<void> {
	const rows = await getDb(env).selectDistinct({ provider: domains.sendingProvider }).from(domains);
	const providers = rows.map((row) => row.provider).filter((provider) => provider === "resend" || provider === "ses");
	if (providers.length) await reconcileQuotas(env, providers, now.getTime());
}
