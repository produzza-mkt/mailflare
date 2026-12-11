import { existsSync, mkdirSync } from "node:fs";
import { getDb } from "@/db";
import { domains as domainsTable } from "@/db/schema";
import type { TenantScope } from "@/lib/tenancy";
import { Notifier } from "../imap/notifier";
import { createNodeRuntime } from "../runtime/env";
import { applyMigrations } from "../runtime/migrate";
import type { InProcessQueue } from "../runtime/queue";
import type { NodeRuntime } from "../runtime/types";
import { runWithTenant, runWithoutTenant } from "./context";
import { tenantEnvSource, type EnvSource } from "./env-vars";
import type { MailTenantScope } from "./mail-scope";
import { normalizeHostName, type RegistrySnapshot, type TenantRegistry } from "./registry";

/**
 * Opens, runs and closes the tenants' runtimes. Each tenant is a complete single-tenant runtime
 * (`createNodeRuntime`) over its own data directory and variables: its own SQLite database, blobs, queue file,
 * mailer, rate limiters and realtime hub. Its env object is created once, so everything the app caches per env
 * object is per tenant without further work.
 *
 * A runtime is opened at boot for every active tenant (so jobs left in its queue run), and on first use for a
 * tenant created while the server runs. Suspending or deleting a tenant closes its runtime at the next registry
 * check. Configuration changes take effect when the runtime is opened again (restart the server, or suspend and
 * reactivate the tenant).
 */
export type TenantRuntime = {
	id: string;
	runtime: NodeRuntime;
	scope: TenantScope;
	/** Stops what `start` started (queue consumers, scheduler) and closes the files. */
	close: () => Promise<void>;
	notifier: Notifier | null;
	/** Migrations applied when it was opened. */
	migrated: string[];
};

export type TenantStarter = (runtime: NodeRuntime, scope: TenantScope) => () => void;

export type HostResolution =
	| { kind: "tenant"; id: string; setupPending: boolean }
	| { kind: "suspended" }
	| { kind: "unknown" };

/** Host prefixes that belong to a mail domain rather than to an app host: MTA-STS policy and mail client autoconfiguration. */
const MAIL_HOST_PREFIXES = ["mta-sts.", "autoconfig.", "autodiscover."];

export type ManagerOptions = {
	registry: TenantRegistry;
	processEnv: EnvSource;
	migrationsDir: string;
	/** Attaches the queue consumers and starts the scheduler of one tenant; runs inside the tenant's context. */
	start: TenantStarter;
	/** Poll interval of the per-tenant IMAP notifier, when IMAP is on. */
	imapNotifier?: { pollMs?: number } | null;
	/** How often the registry is checked for suspended, deleted and new tenants. */
	refreshMs?: number;
};

/**
 * A queue's deliveries start from whoever calls `send()` (a request of any tenant, a timer, the boot), so the consumer
 * would inherit that caller's context. Every consumer of a tenant's queue is made to run as that tenant instead.
 */
function bindQueueToTenant(queue: InProcessQueue, scope: TenantScope): void {
	const setConsumer = queue.setConsumer.bind(queue);
	queue.setConsumer = (consumer, options) => setConsumer(
		(body) => runWithTenant(scope, () => consumer(body)),
		options?.onExhausted ? { onExhausted: (body, error) => runWithTenant(scope, () => options.onExhausted!(body, error)) } : options,
	);
}

export class TenantManager {
	readonly registry: TenantRegistry;
	private snapshot: RegistrySnapshot;
	private readonly opened = new Map<string, Promise<TenantRuntime>>();
	private readonly failed = new Map<string, string>();
	private timer: NodeJS.Timeout | null = null;
	private stopping = false;

	constructor(private readonly options: ManagerOptions) {
		this.registry = options.registry;
		this.registry.changed();
		this.snapshot = this.registry.snapshot();
	}

	/** Re-reads the registry when the CLI (or this process) changed it. Cheap: one PRAGMA when nothing changed. */
	refresh(): RegistrySnapshot {
		if (this.registry.changed()) this.snapshot = this.registry.snapshot();
		return this.snapshot;
	}

	/** Opens every active tenant (migrations, consumers, scheduler) and starts watching the registry. Returns per-tenant results. */
	async startAll(): Promise<Array<{ id: string; ok: boolean; migrated?: string[]; error?: string }>> {
		const results: Array<{ id: string; ok: boolean; migrated?: string[]; error?: string }> = [];
		for (const tenant of this.refresh().tenants.values()) {
			if (tenant.status !== "active") continue;
			try {
				const opened = await this.open(tenant.id);
				results.push({ id: tenant.id, ok: true, migrated: opened.migrated });
			} catch (error) {
				results.push({ id: tenant.id, ok: false, error: error instanceof Error ? error.message : String(error) });
			}
		}
		this.timer = setInterval(() => void this.reconcile(), this.options.refreshMs ?? 15_000);
		this.timer.unref();
		return results;
	}

	/** Closes runtimes of tenants that were suspended or deleted, opens new active ones. One tenant failing does not stop the others. */
	async reconcile(): Promise<void> {
		if (this.stopping) return;
		const snapshot = this.refresh();
		for (const id of [...this.opened.keys()]) {
			if (snapshot.tenants.get(id)?.status !== "active") await this.closeTenant(id).catch((error) => console.error(`Tenant ${id}: close failed`, error));
		}
		for (const tenant of snapshot.tenants.values()) {
			if (tenant.status === "active" && !this.opened.has(tenant.id) && !this.failed.has(tenant.id)) {
				await this.open(tenant.id).catch(() => undefined);
			}
		}
	}

	/** The runtime of an active tenant, opened on first use. Throws for an unknown or suspended tenant. */
	open(id: string): Promise<TenantRuntime> {
		const record = this.refresh().tenants.get(id);
		if (!record || record.status !== "active") return Promise.reject(new Error(`Tenant ${id} is not active`));
		if (this.stopping) return Promise.reject(new Error("Shutting down"));
		let pending = this.opened.get(id);
		if (!pending) {
			// Opened outside any request's context: timers and queue pumps created here must not inherit a caller's tenant.
			pending = runWithoutTenant(() => this.openNow(id));
			this.opened.set(id, pending);
			pending.then(
				() => this.failed.delete(id),
				(error) => {
					this.opened.delete(id);
					const message = error instanceof Error ? error.message : String(error);
					this.failed.set(id, message);
					console.error(`Tenant ${id}: could not be opened: ${message}`);
				},
			);
		}
		return pending;
	}

	/** Allows a failed tenant to be retried (after the operator fixed it), e.g. by `reconcile`. */
	retry(id: string): void {
		this.failed.delete(id);
	}

	private async openNow(id: string): Promise<TenantRuntime> {
		const dataDir = this.registry.tenantDir(id);
		if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
		const config = this.registry.config(id);
		const runtime = createNodeRuntime({ dataDir, source: tenantEnvSource(this.options.processEnv, config) });
		const scope: TenantScope = Object.freeze({ id, env: runtime.env });
		const closeFiles = () => {
			try { runtime.queueStore.close(); } catch { /* already closed */ }
			try { runtime.database?.db.close(); } catch { /* already closed */ }
		};
		let migrated: string[] = [];
		try {
			if (!runtime.database) throw new Error("tenancy needs the local SQLite database (DATABASE_URL is not supported in tenancy mode)");
			migrated = await applyMigrations(runtime.database, this.options.migrationsDir);
			if (migrated.length) console.log(`Tenant ${id}: applied ${migrated.length} migration(s), last ${migrated.at(-1)}`);
			await runWithTenant(scope, () => this.reconcileDomains(id, runtime.env));
		} catch (error) {
			closeFiles();
			throw error;
		}
		for (const queue of [runtime.inboundQueue, runtime.outboundQueue, runtime.agentQueue]) bindQueueToTenant(queue, scope);
		const stop = runWithTenant(scope, () => this.options.start(runtime, scope));
		const notifier = this.options.imapNotifier ? runWithTenant(scope, () => new Notifier(runtime.env, this.options.imapNotifier?.pollMs, runtime.realtime)) : null;
		notifier?.start();
		const close = async () => {
			stop();
			notifier?.stop();
			await Promise.allSettled([runtime.inboundQueue.stop(), runtime.outboundQueue.stop(), runtime.agentQueue.stop()]);
			closeFiles();
		};
		return { id, runtime, scope, close, notifier, migrated };
	}

	/**
	 * Claims, in the registry, the mail domains the tenant's own database lists (added before tenancy, restored from a
	 * backup, or added by a path without the claim hook). A domain another tenant holds is reported and left alone: it
	 * receives no mail and no logins for this tenant.
	 */
	private async reconcileDomains(id: string, env: CloudflareEnv): Promise<void> {
		const rows = await getDb(env).select({ hostname: domainsTable.hostname }).from(domainsTable);
		for (const row of rows) {
			try {
				this.registry.claimDomain(id, row.hostname);
			} catch (error) {
				console.error(`Tenant ${id}: mail domain ${row.hostname} is not routed to it: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}

	async closeTenant(id: string): Promise<void> {
		const pending = this.opened.get(id);
		if (!pending) return;
		this.opened.delete(id);
		const opened = await pending.catch(() => null);
		await opened?.close();
		console.log(`Tenant ${id}: closed`);
	}

	/** Which tenant an HTTP Host belongs to. Never a default: anything not registered is unknown. */
	resolveHost(rawHost: string | null | undefined): HostResolution {
		const host = normalizeHostName(rawHost);
		if (!host) return { kind: "unknown" };
		const snapshot = this.refresh();
		let id = snapshot.hosts.get(host);
		if (!id) {
			const prefix = MAIL_HOST_PREFIXES.find((candidate) => host.startsWith(candidate));
			if (prefix) id = snapshot.domains.get(host.slice(prefix.length));
		}
		const tenant = id ? snapshot.tenants.get(id) : undefined;
		if (!tenant) return { kind: "unknown" };
		if (tenant.status !== "active") return { kind: "suspended" };
		return { kind: "tenant", id: tenant.id, setupPending: tenant.setupPending };
	}

	/** The tenant that owns the domain of a mail address, as "unknown" (no such domain), "suspended", or its id. */
	resolveMailDomain(address: string): { kind: "tenant"; id: string } | { kind: "suspended" } | { kind: "unknown" } {
		const at = address.lastIndexOf("@");
		const domain = at >= 0 ? normalizeHostName(address.slice(at + 1)) : null;
		if (!domain) return { kind: "unknown" };
		const snapshot = this.refresh();
		const id = snapshot.domains.get(domain);
		const tenant = id ? snapshot.tenants.get(id) : undefined;
		if (!tenant) return { kind: "unknown" };
		if (tenant.status !== "active") return { kind: "suspended" };
		return { kind: "tenant", id: tenant.id };
	}

	isActive(id: string): boolean {
		return this.refresh().tenants.get(id)?.status === "active";
	}

	/** The scope an IMAP/SMTP session works in once it knows its tenant. */
	mailScope(opened: TenantRuntime): MailTenantScope {
		return {
			key: opened.id,
			env: opened.runtime.env,
			mailer: opened.runtime.mailer,
			notifier: opened.notifier,
			active: () => this.isActive(opened.id) && this.opened.has(opened.id),
			run: (fn) => runWithTenant(opened.scope, fn),
		};
	}

	/** Mail login routing: the tenant of the login address's domain, or null (unknown domain, suspended tenant, not openable). */
	async mailTenantFor(address: string): Promise<MailTenantScope | null> {
		const resolved = this.resolveMailDomain(address);
		if (resolved.kind !== "tenant") return null;
		const opened = await this.open(resolved.id).catch(() => null);
		return opened ? this.mailScope(opened) : null;
	}

	/** Inbound SMTP routing: like `mailTenantFor`, but tells an unknown domain (550) from a tenant that cannot take mail now (451). */
	async inboundTenantFor(address: string): Promise<MailTenantScope | "unknown" | "unavailable"> {
		const resolved = this.resolveMailDomain(address);
		if (resolved.kind === "unknown") return "unknown";
		if (resolved.kind === "suspended") return "unavailable";
		const opened = await this.open(resolved.id).catch(() => null);
		return opened ? this.mailScope(opened) : "unavailable";
	}

	ids(): string[] {
		return [...this.opened.keys()];
	}

	async stop(): Promise<void> {
		this.stopping = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		await Promise.allSettled([...this.opened.keys()].map((id) => this.closeTenant(id)));
	}
}
