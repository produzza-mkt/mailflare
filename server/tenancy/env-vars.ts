/**
 * Every environment variable the self-hosted app reads, and how multi-tenancy treats it (docs/multi-tenancy.md has
 * the same table for operators; tests/tenancy-env-vars.test.mjs fails when the code reads a variable that is not here,
 * so an upstream sync cannot add one unclassified).
 *
 * - `process`: one value for the whole process, from the process environment. Setting it per tenant is refused.
 * - `tenant`: per tenant only, from the control store. The process value is NOT used as a fallback: an operator's
 *   OIDC provider, Cloudflare token or backup bucket must not silently reach every tenant. In tenancy mode a process
 *   value of such a variable is ignored (and reported at boot); `tenant adopt --import-env` copies it into the first tenant.
 * - `inherit`: per tenant when set there, else the process value. Only for values that are not a tenant's secret.
 */
export type EnvScope = "process" | "tenant" | "inherit";

export const ENV_VARS: Readonly<Record<string, EnvScope>> = {
	// Process, network and listeners
	DATA_DIR: "process",
	PUBLIC_DIR: "process",
	HOST: "process",
	PORT: "process",
	NODE_ENV: "process",
	MAILFLARE_RUNTIME: "process",
	MAX_HTTP_HEADER_SIZE: "process",
	MIGRATIONS_DIR: "process",
	TRUST_PROXY: "process",
	MAIL_HOSTNAME: "process",
	SMTP_INBOUND_PORT: "process",
	SMTP_INBOUND_HOST: "process",
	SMTP_MAX_SIZE: "process",
	SMTP_TLS_KEY: "process",
	SMTP_TLS_CERT: "process",
	SMTP_TLS_HOSTS_DIR: "process",
	SMTP_TLS_REJECT_UNAUTHORIZED: "process",
	IMAP_ENABLED: "process",
	IMAP_PORT: "process",
	IMAP_STARTTLS_PORT: "process",
	IMAP_HOST: "process",
	IMAP_MAX_CONNECTIONS: "process",
	IMAP_MAX_CONNECTIONS_PER_IP: "process",
	IMAP_MAX_MESSAGE_SIZE: "process",
	IMAP_ALLOW_PLAINTEXT: "process",
	SUBMISSION_ENABLED: "process",
	SUBMISSION_PORT: "process",
	SUBMISSIONS_PORT: "process",
	SUBMISSION_HOST: "process",
	SUBMISSION_MAX_CONNECTIONS_PER_IP: "process",
	SUBMISSION_MAX_PER_HOUR: "process",
	SUBMISSION_MAX_RECIPIENTS_PER_HOUR: "process",
	SUBMISSION_ALLOW_PLAINTEXT: "process",
	// Storage engine (tenancy mode needs the local SQLite: DATABASE_URL is refused at boot)
	DATABASE_URL: "process",
	DATABASE_DRIVER: "process",
	DATABASE_AUTH_TOKEN: "process",
	MAILFLARE_DB_DIALECT: "process",
	SQLITE_CACHE_KB: "process",
	SQLITE_MMAP_BYTES: "process",
	SQLITE_SYNCHRONOUS: "process",
	SQLITE_TEMP_STORE: "process",
	// Shared services whose data is not a tenant's
	GITHUB_UPDATE_TOKEN: "process",
	GITHUB_UPDATE_REF: "process",
	GITHUB_UPDATE_REPO: "process",
	SPAMHAUS_DQS_KEY: "process",
	ABUSECH_AUTH_KEY: "process",
	SPAM_DOMAIN_AGE_CHECK: "process",
	APNS_KEY_ID: "process",
	APNS_TEAM_ID: "process",
	APNS_PRIVATE_KEY: "process",
	APNS_RELAY_URL: "process",
	// Build time (inlined by Next into the browser bundle; one value per image)
	NEXT_PUBLIC_MAILFLARE_UPLOADS: "process",
	NEXT_PUBLIC_MAILFLARE_REALTIME: "process",
	NEXT_PUBLIC_TURNSTILE_SITE_KEY: "process",
	NEXT_PUBLIC_VAPID_PUBLIC_KEY: "process",
	// Tenancy itself
	MAILFLARE_TENANCY: "process",
	MAILFLARE_TENANCY_KEY: "process",

	// Per tenant, no fallback
	APP_URL: "tenant",
	MAILFLARE_LICENSE_PLAN: "tenant",
	INBOUND_WEBHOOK_SECRET: "tenant",
	INBOUND_REQUIRE_SIGNED_HEADERS: "tenant",
	BACKUP_RECOVERY_SECRET: "tenant",
	MCP_ENCRYPTION_KEY: "tenant",
	SMTP_URL: "tenant",
	RESEND_API_KEY: "tenant",
	RESEND_BASE_URL: "tenant",
	RESEND_CUSTOM_MESSAGE_ID: "tenant",
	RESEND_OMIT_HEADERS: "tenant",
	AWS_ACCESS_KEY_ID: "tenant",
	AWS_SECRET_ACCESS_KEY: "tenant",
	AWS_REGION: "tenant",
	AWS_DEFAULT_REGION: "tenant",
	CF_TOKEN: "tenant",
	CF_API_KEY: "tenant",
	CF_EMAIL: "tenant",
	CF_ACCOUNT_ID: "tenant",
	CF_EMAIL_WORKER_NAME: "tenant",
	B2_KEY_ID: "tenant",
	B2_APPLICATION_KEY: "tenant",
	B2_BUCKET: "tenant",
	B2_ENDPOINT: "tenant",
	S3_BUCKET: "tenant",
	S3_REGION: "tenant",
	S3_ACCESS_KEY_ID: "tenant",
	S3_SECRET_ACCESS_KEY: "tenant",
	AI_MODEL: "tenant",
	AI_BASE_URL: "tenant",
	AI_API_KEY: "tenant",
	VAPID_PUBLIC_KEY: "tenant",
	VAPID_PRIVATE_KEY: "tenant",
	VAPID_SUBJECT: "tenant",
	OIDC_ISSUER: "tenant",
	OIDC_CLIENT_ID: "tenant",
	OIDC_CLIENT_SECRET: "tenant",
	// Fork (docs/import-api.md): the operator import API is switched on per install, for the migration window only.
	MAILFLARE_IMPORT_API: "tenant",
	// Fork: language of whoever has not chosen one yet.
	MAILFLARE_DEFAULT_LOCALE: "tenant",
	COWORKINC_OIDC_ISSUER: "tenant",
	COWORKINC_OIDC_CLIENT_ID: "tenant",
	COWORKINC_OIDC_CLIENT_SECRET: "tenant",
	COWORKINC_OIDC_LABEL: "tenant",
	COWORKINC_OIDC_REQUIRED_CLAIMS: "tenant",
	COWORKINC_PASSWORD_LOGIN: "tenant",
	OIDC_LABEL: "tenant",
	OIDC_REQUIRED_CLAIMS: "tenant",
	PASSWORD_LOGIN: "tenant",
	PLUGIN_ENCRYPTION_KEY: "tenant",
	// Plugin app-authentik (docs of the plugin): leaving accounts are suspended after asking the tenant's own Authentik.
	AUTHENTIK_URL: "tenant",
	AUTHENTIK_API_TOKEN: "tenant",
	AUTHENTIK_REQUIRED_GROUP: "tenant",
	AUTHENTIK_MAX_SUSPENSIONS_PER_HOUR: "tenant",
	// Settings of the official plugins. email-imap also reads IMAP_HOST and IMAP_PORT, which name this server's own
	// listener: in tenancy mode that plugin cannot be configured.
	MAILFLARE_ENCRYPTION_KEY: "tenant",
	RESEND_SYSTEM_EMAIL_FROM: "tenant",
	SES_SYSTEM_EMAIL_FROM: "tenant",
	CF_SYSTEM_EMAIL_FROM: "tenant",
	SMTP_HOST: "tenant",
	SMTP_PORT: "tenant",
	SMTP_SECURITY: "tenant",
	SMTP_USER: "tenant",
	SMTP_PASSWORD: "tenant",
	SMTP_SYSTEM_EMAIL_FROM: "tenant",
	IMAP_USER: "tenant",
	IMAP_PASSWORD: "tenant",
	IMAP_SECURITY: "tenant",
	IMAP_MAILBOX: "tenant",
	CF_VIDEO_TOKEN: "tenant",
	CF_VIDEO_APP_ID: "tenant",
	CF_VIDEO_PRESET: "tenant",
	CF_CALL_PRESET: "tenant",
	CF_VIDEO_SECRET: "tenant",
	JITSI_DOMAIN: "tenant",
	JITSI_SECRET: "tenant",

	// Per tenant when set, else the process value: the Turnstile site key is baked into the image, so its secret is shared by default.
	TURNSTILE_SECRET_KEY: "inherit",
};

export function envScope(name: string): EnvScope | undefined {
	return Object.hasOwn(ENV_VARS, name) ? ENV_VARS[name] : undefined;
}

/** The names a tenant may set in its configuration. */
export function isTenantConfigurable(name: string): boolean {
	const scope = envScope(name);
	return scope === "tenant" || scope === "inherit";
}

export type EnvSource = Record<string, string | undefined>;

/** What changes the server itself: never in a tenant's env, so no tenant admin can start an update of the shared image. */
const OPERATOR_ONLY = new Set(["GITHUB_UPDATE_TOKEN", "GITHUB_UPDATE_REF", "GITHUB_UPDATE_REPO", "MAILFLARE_TENANCY_KEY"]);

/**
 * The variables one tenant's runtime is built from: the process environment without the per-tenant names, then the
 * tenant's own values. `tenant` names never fall back to the process; `inherit` names do.
 */
export function tenantEnvSource(processEnv: EnvSource, tenantConfig: EnvSource): EnvSource {
	const source: EnvSource = {};
	for (const [name, value] of Object.entries(processEnv)) {
		if (envScope(name) !== "tenant" && !OPERATOR_ONLY.has(name)) source[name] = value;
	}
	for (const [name, value] of Object.entries(tenantConfig)) {
		if (isTenantConfigurable(name)) source[name] = value;
	}
	return source;
}

/** The per-tenant variables that are set, for the env object: plugins read theirs from it by name. */
export function tenantVariables(source: EnvSource): Record<string, string> {
	return Object.fromEntries(Object.keys(ENV_VARS).flatMap((name) => {
		const value = ENV_VARS[name] === "process" ? "" : source[name]?.trim();
		return value ? [[name, value]] : [];
	}));
}

/**
 * Removes the per-tenant names from the process environment. Plugins read theirs as `env[name] ?? process.env[name]`,
 * so a value left there would reach every tenant that did not set its own.
 */
export function dropTenantVariables(processEnv: EnvSource): void {
	for (const name of Object.keys(processEnv)) if (envScope(name) === "tenant") delete processEnv[name];
}

/** Per-tenant names set in the process environment: ignored in tenancy mode, reported at boot. */
export function ignoredProcessVariables(processEnv: EnvSource): string[] {
	return Object.keys(processEnv).filter((name) => envScope(name) === "tenant" && processEnv[name]?.trim()).sort();
}
