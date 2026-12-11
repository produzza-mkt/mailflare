interface CloudflareEnv {
	DB: D1Database;
	/** The raw D1 binding, kept on the primary while `DB` is a read-replica session (set by `withD1ReadSession`). */
	DB_PRIMARY?: D1Database;
	/** Connection string for an external database (PostgreSQL, MySQL, libSQL, ...); unset keeps D1. See docs/databases.md. */
	DATABASE_URL?: string;
	/** Driver override when it cannot be inferred from DATABASE_URL (neon, postgres-js, pglite, planetscale, ...). */
	DATABASE_DRIVER?: string;
	/** Auth token for libSQL / Turso. */
	DATABASE_AUTH_TOKEN?: string;
	/** Hyperdrive binding, used as the connection string when DATABASE_URL is unset. */
	HYPERDRIVE?: { connectionString: string };
	EMAIL: SendEmail;
	BUCKET: R2Bucket;
	INBOUND_QUEUE: Queue<import("./src/lib/email/inbound").InboundQueueMessage>;
	AGENT_QUEUE?: Queue<{ kind: "agent.draft"; jobId: string }>;
	AI?: Ai;
	AI_MODEL?: string;
	AI_BASE_URL?: string;
	AI_API_KEY?: string;
	/** Encrypts saved MCP tokens (at least 16 characters). Without it they are stored in plain text after a warning. */
	MCP_ENCRYPTION_KEY?: string;
	// The outbound queue also carries webhook retries and import job chunks so that scheduled redelivery needs no extra binding.
	OUTBOUND_QUEUE: Queue<
		| import("./src/lib/email/send").OutboundQueueMessage
		| import("./src/lib/email/webhooks").WebhookRetryMessage
		| import("./src/lib/import/jobs-types").ImportJobMessage
	>;
	ASSETS: Fetcher;
	IMAGES: ImagesBinding;
	WORKER_SELF_REFERENCE: Fetcher;
	REALTIME: DurableObjectNamespace<
		import("./src/lib/realtime/hub").RealtimeHub
	>;
	LOGIN_RATE_LIMIT?: RateLimit;
	/** Mobile device sign-in (`/api/auth/device`), stricter than the web login. */
	DEVICE_LOGIN_RATE_LIMIT?: RateLimit;
	/** CalDAV/CardDAV requests per app password (600 per minute). */
	DAV_RATE_LIMIT?: RateLimit;
	/** CalDAV/CardDAV writes (PUT, DELETE) per user, 120 per minute. */
	DAV_WRITE_RATE_LIMIT?: RateLimit;
	/** APNs auth key for the mobile push relay (src/lib/push/native.ts). */
	APNS_KEY_ID?: string;
	APNS_TEAM_ID?: string;
	/** The .p8 file contents (PKCS#8 PEM). */
	APNS_PRIVATE_KEY?: string;
	/** Origin of a Mailflare push relay (mailflare-relay); lets this server push without APNS_* keys. */
	APNS_RELAY_URL?: string;
	/** Spamhaus Data Query Service key; enables ZEN (sending IP) and DBL (domain) checks in spam analysis. */
	SPAMHAUS_DQS_KEY?: string;
	/** abuse.ch Auth-Key; enables URLhaus malware-host checks for links in incoming mail. */
	ABUSECH_AUTH_KEY?: string;
	/** "off" disables the RDAP domain-age check in spam analysis. */
	SPAM_DOMAIN_AGE_CHECK?: string;
	AGENT_RATE_LIMIT?: RateLimit;
	/**
	 * Backblaze B2 storage. When all four are set, B2 replaces the R2 binding for raw mail, attachments, Drive,
	 * avatars, branding and backups. B2_ENDPOINT is the S3-compatible host, e.g. s3.us-west-004.backblazeb2.com.
	 */
	B2_KEY_ID?: string;
	B2_APPLICATION_KEY?: string;
	B2_BUCKET?: string;
	B2_ENDPOINT?: string;
	/**
	 * AWS S3 storage, used when B2 is not configured. Credentials fall back to AWS_ACCESS_KEY_ID /
	 * AWS_SECRET_ACCESS_KEY (read from the environment), so an existing SES key can serve both.
	 */
	S3_BUCKET?: string;
	S3_REGION?: string;
	S3_ACCESS_KEY_ID?: string;
	S3_SECRET_ACCESS_KEY?: string;
	CF_TOKEN?: string;
	/** Deployed Worker name Email Routing rules target; defaults to "mailflare". */
	CF_EMAIL_WORKER_NAME?: string;
	CF_API_KEY?: string;
	CF_EMAIL?: string;
	TURNSTILE_SECRET_KEY?: string;
	GITHUB_UPDATE_TOKEN?: string;
	GITHUB_UPDATE_REF?: string;
	GITHUB_UPDATE_REPO?: string;
	/** "node" when served by the self-hosted runtime in server/, "vercel" on Vercel; unset on Workers. */
	MAILFLARE_RUNTIME?: "node" | "vercel";
	/** "team" or "pro" keeps the install on that plan without a license key or Paymug. Anything else is ignored. */
	MAILFLARE_LICENSE_PLAN?: string;
	/** Shared secret the Cloudflare email relay signs inbound webhooks with (self-hosted only). */
	INBOUND_WEBHOOK_SECRET?: string;
	BACKUP_RECOVERY_SECRET?: string;
	/** "1" refuses relays that do not sign the header map with a timestamp (relay Worker v2). */
	INBOUND_REQUIRE_SIGNED_HEADERS?: string;
	/** Cloudflare account id, needed for the Email Sending REST API off Workers. */
	CF_ACCOUNT_ID?: string;
	/** Public origin of this install (https://mail.example.com) when it sits behind a proxy. */
	APP_URL?: string;
	/** Node runtime only: set when a reverse proxy terminates TLS, so x-forwarded-proto is trusted. */
	TRUST_PROXY?: string;
	/** OpenID Connect sign-in (docs/sso-oidc.md). Unset turns the feature off entirely. */
	OIDC_ISSUER?: string;
	OIDC_CLIENT_ID?: string;
	OIDC_CLIENT_SECRET?: string;
	/** Space-separated; default "openid email profile". */
	OIDC_SCOPES?: string;
	OIDC_BUTTON_LABEL?: string;
	/** "1" creates an account on first sign-in for a verified address on a managed domain. */
	OIDC_AUTO_PROVISION?: string;
	/** "1" refuses password sign-in and reset for everyone but the primary admin. */
	OIDC_DISABLE_PASSWORD_LOGIN?: string;
	/** "1" counts the provider's sign-in as the account's second step. */
	OIDC_TRUST_MFA?: string;
	/** Fork, offboarding (docs/sso-oidc.md): "1" checks every bound account at the provider and suspends revoked ones. */
	OIDC_OFFBOARDING?: string;
	/** Minutes between two checks of one account (default 15, 5 to 1440). */
	OIDC_ACCESS_CHECK_MINUTES?: string;
	/** Minutes a refusal must persist before suspension (default 15, 0 to 1440). */
	OIDC_REVOCATION_GRACE_MINUTES?: string;
	/** More refusals than this within an hour hold every suspension (default 5). */
	OIDC_OFFBOARDING_MAX_PER_HOUR?: string;
	/** "0" keeps a provider suspension until an admin lifts it; by default a new provider sign-in lifts it. */
	OIDC_OFFBOARDING_AUTO_REINSTATE?: string;
	/** "1" lets offboarding suspend the primary admin too (off: the primary admin is the break-glass account). */
	OIDC_OFFBOARDING_PRIMARY_ADMIN?: string;
	/** "1" accepts OpenID Connect back-channel logout tokens at /api/auth/oidc/backchannel-logout. */
	OIDC_BACKCHANNEL_LOGOUT?: string;
	/** Fork: outbound retry window in hours (docs/outbound-delivery.md). */
	OUTBOUND_RETRY_HOURS?: string;
	/** Fork: quota alert thresholds in percent, comma separated, or "off" (docs/outbound-delivery.md). */
	OUTBOUND_QUOTA_ALERTS?: string;
	/** Fork: hourly sending ceiling per account, in messages; "0" disables it (docs/outbound-delivery.md). */
	OUTBOUND_MAX_PER_HOUR?: string;
	/** Fork: hourly sending ceiling per account, in recipients; "0" disables it (docs/outbound-delivery.md). */
	OUTBOUND_MAX_RECIPIENTS_PER_HOUR?: string;
	/** Fork: hourly sending ceiling for the whole tenant, in messages; "0" disables it (docs/outbound-delivery.md). */
	OUTBOUND_TENANT_MAX_PER_HOUR?: string;
	/** Fork: the SES tenant this install sends as (docs/outbound-delivery.md). */
	SES_TENANT_NAME?: string;
	/** Fork: the SES configuration set named on every send (docs/outbound-delivery.md). */
	SES_CONFIGURATION_SET?: string;
	/** VAPID public key (uncompressed P-256 point, URL-safe base64) for Web Push. */
	VAPID_PUBLIC_KEY?: string;
	/** VAPID private scalar (URL-safe base64). Keep this secret. */
	VAPID_PRIVATE_KEY?: string;
	/** Contact URI for VAPID, e.g. mailto:admin@example.com or https://mail.example.com. */
	VAPID_SUBJECT?: string;
}
