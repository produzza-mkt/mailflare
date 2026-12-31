import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { getDatabaseConfig, withDatabase } from "@/db/with-database";
import { withStorage } from "@/lib/storage";
import { openFileBucket } from "./file-bucket";
import { mailerConfigFromEnv, openMailer, type Mailer } from "./mailer";
import { openAssets, openRateLimiter } from "./misc";
import { openQueue, openQueueStore, type InProcessQueue } from "./queue";
import { INBOUND_MAX_RETRIES, inboundRetryDelaySeconds } from "@/lib/email/inbound-retry";
import { RealtimeHubRegistry } from "./realtime";
import { openSqliteDatabase, type SqliteDatabase } from "./sqlite-database";
import type { NodeRuntime } from "./types";

export type NodeRuntimeOptions = {
	/** Where the variables below are read from: `process.env`, or one tenant's own values (server/tenancy). */
	source?: Record<string, string | undefined>;
	/** The data directory, in place of the DATA_DIR variable. */
	dataDir?: string;
	/** More values for the env object, for names this file does not list (the variables of plugins, per tenant). */
	extra?: Record<string, string>;
};

/**
 * Assemble a `CloudflareEnv` for the Node runtime from environment variables
 * and local resources. Everything the app reaches through `getEnv()` is here,
 * so application code does not know which platform it runs on.
 */
export function createNodeRuntime(options: NodeRuntimeOptions = {}): NodeRuntime {
	const source = options.source ?? process.env;
	const optional = (name: string): string | undefined => source[name]?.trim() || undefined;
	const dataDir = options.dataDir ?? resolve(optional("DATA_DIR") ?? "./data");
	mkdirSync(join(dataDir, "blobs"), { recursive: true });

	// DATABASE_URL moves the data to PostgreSQL, MySQL or libSQL; otherwise it lives in a local SQLite file.
	const database = getDatabaseConfig({}).driver === "d1" ? openSqliteDatabase(join(dataDir, "mailflare.sqlite")) : undefined;
	const bucket = openFileBucket(join(dataDir, "blobs"));
	const mailer = openMailer(mailerConfigFromEnv(source));
	// Jobs survive a restart in a file of their own, apart from the app database.
	const queueStore = openQueueStore(dataDir, { secretKey: optional("MCP_ENCRYPTION_KEY") });
	// Mail already accepted from the sender waits out a longer outage (about four hours) before it is set aside.
	const inboundQueue = openQueue("mailflare-inbound", queueStore, { maxRetries: INBOUND_MAX_RETRIES, retryDelayMs: (attempt) => inboundRetryDelaySeconds(attempt) * 1000 });
	const outboundQueue = openQueue("mailflare-outbound", queueStore);
	const agentQueue = openQueue("mailflare-agent", queueStore);
	const realtime = new RealtimeHubRegistry();
	const publicDir = resolve(optional("PUBLIC_DIR") ?? "./public");

	const env = {
		...options.extra,
		DB: database,
		BUCKET: bucket,
		EMAIL: mailer,
		INBOUND_QUEUE: inboundQueue,
		OUTBOUND_QUEUE: outboundQueue,
		AGENT_QUEUE: agentQueue,
		AI_MODEL: optional("AI_MODEL"),
		AI_BASE_URL: optional("AI_BASE_URL"),
		AI_API_KEY: optional("AI_API_KEY"),
		MCP_ENCRYPTION_KEY: optional("MCP_ENCRYPTION_KEY"),
		MAILFLARE_LICENSE_PLAN: optional("MAILFLARE_LICENSE_PLAN"),
		PLUGIN_ENCRYPTION_KEY: optional("PLUGIN_ENCRYPTION_KEY"),
		REALTIME: realtime.namespace(),
		ASSETS: openAssets(publicDir),
		IMAGES: undefined as unknown as CloudflareEnv["IMAGES"],
		WORKER_SELF_REFERENCE: undefined as unknown as CloudflareEnv["WORKER_SELF_REFERENCE"],
		LOGIN_RATE_LIMIT: openRateLimiter(20, 60),
		DEVICE_LOGIN_RATE_LIMIT: openRateLimiter(10, 60),
		DAV_RATE_LIMIT: openRateLimiter(600, 60),
		DAV_WRITE_RATE_LIMIT: openRateLimiter(120, 60),
		AGENT_RATE_LIMIT: openRateLimiter(120, 60),
		B2_KEY_ID: optional("B2_KEY_ID"),
		B2_APPLICATION_KEY: optional("B2_APPLICATION_KEY"),
		B2_BUCKET: optional("B2_BUCKET"),
		B2_ENDPOINT: optional("B2_ENDPOINT"),
		S3_BUCKET: optional("S3_BUCKET"),
		S3_REGION: optional("S3_REGION") ?? optional("AWS_REGION"),
		S3_ACCESS_KEY_ID: optional("S3_ACCESS_KEY_ID") ?? optional("AWS_ACCESS_KEY_ID"),
		S3_SECRET_ACCESS_KEY: optional("S3_SECRET_ACCESS_KEY") ?? optional("AWS_SECRET_ACCESS_KEY"),
		CF_TOKEN: optional("CF_TOKEN"),
		CF_API_KEY: optional("CF_API_KEY"),
		CF_EMAIL: optional("CF_EMAIL"),
		CF_EMAIL_WORKER_NAME: optional("CF_EMAIL_WORKER_NAME"),
		TURNSTILE_SECRET_KEY: optional("TURNSTILE_SECRET_KEY"),
		GITHUB_UPDATE_TOKEN: optional("GITHUB_UPDATE_TOKEN"),
		GITHUB_UPDATE_REF: optional("GITHUB_UPDATE_REF"),
		GITHUB_UPDATE_REPO: optional("GITHUB_UPDATE_REPO"),
		// Marks the runtime for the few places that must behave differently.
		MAILFLARE_RUNTIME: "node",
		APP_URL: optional("APP_URL")?.replace(/\/$/, ""),
		// Whether a reverse proxy sits in front: its x-forwarded-proto is then trusted (server/index.ts).
		TRUST_PROXY: optional("TRUST_PROXY"),
		INBOUND_WEBHOOK_SECRET: optional("INBOUND_WEBHOOK_SECRET"),
		BACKUP_RECOVERY_SECRET: optional("BACKUP_RECOVERY_SECRET"),
		// Resend provider settings (src/lib/email/outbound-provider.ts, resend-api.ts): the key fallback and a
		// Resend-compatible API, read from env on Workers and passed through here for the Node runtime.
		RESEND_BASE_URL: optional("RESEND_BASE_URL"),
		RESEND_CUSTOM_MESSAGE_ID: optional("RESEND_CUSTOM_MESSAGE_ID"),
		RESEND_OMIT_HEADERS: optional("RESEND_OMIT_HEADERS"),
		VAPID_PUBLIC_KEY: optional("VAPID_PUBLIC_KEY"),
		VAPID_PRIVATE_KEY: optional("VAPID_PRIVATE_KEY"),
		VAPID_SUBJECT: optional("VAPID_SUBJECT"),
		// Documented in .env.docker.example / docs/deploy-docker.md and read from env by the app. Without
		// them here they never reached the code (INBOUND_REQUIRE_SIGNED_HEADERS=1 stayed off).
		INBOUND_REQUIRE_SIGNED_HEADERS: optional("INBOUND_REQUIRE_SIGNED_HEADERS"),
		// Node-only sign-in settings: they reach the code only through this list.
		COWORKINC_OIDC_ISSUER: optional("COWORKINC_OIDC_ISSUER"),
		COWORKINC_OIDC_CLIENT_ID: optional("COWORKINC_OIDC_CLIENT_ID"),
		COWORKINC_OIDC_CLIENT_SECRET: optional("COWORKINC_OIDC_CLIENT_SECRET"),
		COWORKINC_OIDC_LABEL: optional("COWORKINC_OIDC_LABEL"),
		COWORKINC_OIDC_REQUIRED_CLAIMS: optional("COWORKINC_OIDC_REQUIRED_CLAIMS"),
		COWORKINC_PASSWORD_LOGIN: optional("COWORKINC_PASSWORD_LOGIN"),
		OIDC_ISSUER: optional("OIDC_ISSUER"),
		OIDC_CLIENT_ID: optional("OIDC_CLIENT_ID"),
		OIDC_CLIENT_SECRET: optional("OIDC_CLIENT_SECRET"),
		OIDC_LABEL: optional("OIDC_LABEL"),
		OIDC_REQUIRED_CLAIMS: optional("OIDC_REQUIRED_CLAIMS"),
		PASSWORD_LOGIN: optional("PASSWORD_LOGIN"),
		RESEND_API_KEY: optional("RESEND_API_KEY"),
		AWS_ACCESS_KEY_ID: optional("AWS_ACCESS_KEY_ID"),
		AWS_SECRET_ACCESS_KEY: optional("AWS_SECRET_ACCESS_KEY"),
		AWS_REGION: optional("AWS_REGION"),
		AWS_DEFAULT_REGION: optional("AWS_DEFAULT_REGION"),
		CF_ACCOUNT_ID: optional("CF_ACCOUNT_ID"),
		SPAMHAUS_DQS_KEY: optional("SPAMHAUS_DQS_KEY"),
		ABUSECH_AUTH_KEY: optional("ABUSECH_AUTH_KEY"),
		SPAM_DOMAIN_AGE_CHECK: optional("SPAM_DOMAIN_AGE_CHECK"),
		APNS_KEY_ID: optional("APNS_KEY_ID"),
		APNS_TEAM_ID: optional("APNS_TEAM_ID"),
		APNS_PRIVATE_KEY: optional("APNS_PRIVATE_KEY"),
		APNS_RELAY_URL: optional("APNS_RELAY_URL"),
	} as unknown as CloudflareEnv;
	const storageEnv = withDatabase(withStorage(env));
	realtime.bindEnv(storageEnv);

	return {
		env: storageEnv,
		dataDir,
		database: database as unknown as SqliteDatabase | undefined,
		mailer: mailer as unknown as Mailer,
		inboundQueue: inboundQueue as unknown as InProcessQueue,
		outboundQueue: outboundQueue as unknown as InProcessQueue,
		agentQueue: agentQueue as unknown as InProcessQueue,
		queueStore,
		realtime,
	};
}
