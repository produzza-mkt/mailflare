import { resolve } from "node:path";
import { getDatabaseConfig } from "@/db/with-database";
import { currentScope, installTenancy } from "./context";
import { ignoredProcessVariables, type EnvSource } from "./env-vars";
import { createTenantHttpHandler } from "./http";
import { TenantManager, type TenantStarter } from "./manager";
import { RegistryError, TenantRegistry } from "./registry";

/**
 * Multi-tenancy for the self-hosted server (docs/multi-tenancy.md). Off unless `MAILFLARE_TENANCY=1`; with it off
 * nothing in this directory runs and the server behaves exactly as a single-tenant install.
 */
export function tenancyRequested(env: EnvSource = process.env): boolean {
	return ["1", "true", "yes"].includes((env.MAILFLARE_TENANCY ?? "").trim().toLowerCase());
}

/** Log lines written inside a tenant's context say which tenant they are about. */
function prefixConsole(): void {
	for (const level of ["log", "info", "warn", "error"] as const) {
		const original = console[level].bind(console);
		console[level] = (...args: unknown[]) => {
			const scope = currentScope();
			if (scope) original(`[tenant ${scope.id}]`, ...args);
			else original(...args);
		};
	}
}

export type Tenancy = Awaited<ReturnType<typeof startTenancy>>;

export async function startTenancy(options: { processEnv?: EnvSource; dataDir?: string; migrationsDir: string; start: TenantStarter; trustProxy: boolean; imapNotifier?: { pollMs?: number } | null }) {
	const processEnv = options.processEnv ?? process.env;
	if (getDatabaseConfig({}).driver !== "d1") {
		throw new RegistryError("MAILFLARE_TENANCY=1 needs the local SQLite database: unset DATABASE_URL (PostgreSQL/MySQL/libSQL are not supported in tenancy mode yet)");
	}
	const root = options.dataDir ?? resolve(processEnv.DATA_DIR?.trim() || "./data");
	const registry = new TenantRegistry(root, processEnv.MAILFLARE_TENANCY_KEY);
	installTenancy((tenantId, hostname) => {
		registry.claimDomain(tenantId, hostname);
	});
	prefixConsole();
	const ignored = ignoredProcessVariables(processEnv);
	if (ignored.length) console.warn(`Tenancy: these variables are per tenant and their process values are ignored: ${ignored.join(", ")}. Set them per tenant (node dist/tenancy-cli.mjs config set).`);
	const manager = new TenantManager({ registry, processEnv, migrationsDir: options.migrationsDir, start: options.start, imapNotifier: options.imapNotifier });
	const results = await manager.startAll();
	for (const result of results) {
		if (result.ok) console.log(`Tenant ${result.id}: ready${result.migrated?.length ? ` (${result.migrated.length} migration(s) applied)` : ""}`);
		else console.error(`Tenant ${result.id}: NOT started: ${result.error}`);
	}
	console.log(`Tenancy on: ${results.filter((result) => result.ok).length} of ${results.length} active tenant(s) started, data in ${root}`);
	return {
		manager,
		registry,
		http: createTenantHttpHandler({ manager, trustProxy: options.trustProxy }),
		mailTenantFor: (address: string) => manager.mailTenantFor(address),
		inboundTenantFor: (address: string) => manager.inboundTenantFor(address),
		stop: async () => {
			await manager.stop();
			registry.close();
		},
	};
}
