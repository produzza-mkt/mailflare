import { AsyncLocalStorage } from "node:async_hooks";
import { TenantContextError, type TenancyHost, type TenantScope } from "@/lib/tenancy";

/**
 * The tenant context store. It lives on `globalThis`, not in this module: dist/server.mjs and Next's route
 * bundles are separate bundles, and a module-level AsyncLocalStorage would be one instance per bundle. Next runs
 * its handlers in this same process and realm, so a store set around `handle()` here is the one they read.
 */
type Installed = {
	storage: AsyncLocalStorage<TenantScope>;
	host: TenancyHost;
};

declare global {
	var __mailflareTenancyStorage: AsyncLocalStorage<TenantScope> | undefined;
}

/** Reserves a mail domain for a tenant; true when this call made the reservation. Throws when the name is not free. */
export type DomainClaimer = (tenantId: string, hostname: string) => boolean | void;
/** Releases a reservation the tenant's app made. */
export type DomainReleaser = (tenantId: string, hostname: string) => void;
/** Whether the registry gives a mail domain to a tenant. */
export type DomainOwnerCheck = (tenantId: string, hostname: string) => boolean;

/**
 * Turns tenancy on for this process: publishes the host object `src/lib/tenancy` reads, and replaces
 * `globalThis.__mailflareNodeEnv` (what `getEnv()` returns on Node) with a getter that yields the current
 * tenant's env and throws when there is none. Nothing ever falls back to a default tenant.
 */
export function installTenancy(claimMailDomain: DomainClaimer, releaseMailDomain?: DomainReleaser, ownsMailDomain?: DomainOwnerCheck): Installed {
	const storage = globalThis.__mailflareTenancyStorage ?? new AsyncLocalStorage<TenantScope>();
	globalThis.__mailflareTenancyStorage = storage;
	const host: TenancyHost = {
		current: () => storage.getStore(),
		claimMailDomain,
		releaseMailDomain,
		ownsMailDomain,
	};
	globalThis.__mailflareTenancy = host;
	Object.defineProperty(globalThis, "__mailflareNodeEnv", {
		configurable: true,
		enumerable: false,
		get() {
			const scope = storage.getStore();
			if (!scope) throw new TenantContextError("the app environment (getEnv)");
			return scope.env;
		},
		set() {
			throw new Error("In tenancy mode the app environment is per tenant and cannot be replaced");
		},
	});
	return { storage, host };
}

/** Undoes `installTenancy` (tests). */
export function uninstallTenancy(): void {
	delete globalThis.__mailflareTenancy;
	delete (globalThis as { __mailflareNodeEnv?: unknown }).__mailflareNodeEnv;
}

function storage(): AsyncLocalStorage<TenantScope> {
	const store = globalThis.__mailflareTenancyStorage;
	if (!store || !globalThis.__mailflareTenancy) throw new Error("Tenancy is not installed");
	return store;
}

/** Runs `fn` (and everything it awaits, schedules or starts) as `scope`'s tenant. */
export function runWithTenant<T>(scope: TenantScope, fn: () => T): T {
	return storage().run(scope, fn);
}

/** Runs `fn` with no tenant in context, e.g. so a timer created inside does not inherit the caller's tenant. */
export function runWithoutTenant<T>(fn: () => T): T {
	return storage().exit(fn);
}

export function currentScope(): TenantScope | undefined {
	return globalThis.__mailflareTenancyStorage?.getStore();
}
