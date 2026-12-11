import type { Notifier } from "../imap/notifier";
import type { Mailer } from "../runtime/mailer";

/**
 * What a mail session (IMAP, SMTP submission, inbound SMTP) works with once it knows its tenant. With tenancy off
 * the listeners get no resolver and use the single runtime as before.
 */
export type MailTenantScope = {
	/** Partitions per-tenant counters (connections per user, sending limits). */
	key: string;
	env: CloudflareEnv;
	mailer: Mailer;
	notifier: Notifier | null;
	/**
	 * False once the tenant is suspended or deleted, or once the runtime this session was routed to has been replaced
	 * (suspend and activate): sessions check it before every command and end when it turns false.
	 */
	active(): boolean;
	/**
	 * Runs `fn` inside the tenant's context, so code deep inside that calls `getEnv()` reads this tenant. Everything
	 * `fn` awaits, schedules or starts keeps that context; socket and emitter callbacks do not, so a session enters it
	 * again for every piece of work it does after login.
	 */
	run<T>(fn: () => T): T;
	/**
	 * Calls `listener` when the tenant's runtime closes (suspension, deletion, shutdown), before its database closes,
	 * so open sessions can say goodbye. Returns the way to stop listening (call it when the session ends).
	 */
	onClose(listener: () => void): () => void;
};

/** Login routing for IMAP and submission: the tenant of the login address's domain, or null (refused like a bad password). */
export type MailTenantResolver = (address: string) => Promise<MailTenantScope | null>;

/** Inbound SMTP routing per recipient: unknown domain (550) or a tenant that cannot take mail right now (451). */
export type InboundTenantResolver = (address: string) => Promise<MailTenantScope | "unknown" | "unavailable">;

/**
 * The `env` a listener holds in tenancy mode before a session knows its tenant: touching it throws, so nothing can
 * read a tenant's data or settings without first having routed to that tenant.
 */
export function noTenantEnv(): CloudflareEnv {
	return new Proxy({} as CloudflareEnv, {
		get(_target, property) {
			if (property === "then" || typeof property === "symbol") return undefined;
			throw new Error(`No tenant in context: env.${String(property)} was read by a mail session before it was routed to a tenant`);
		},
	});
}
