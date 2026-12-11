/**
 * Multi-tenancy, as the app code sees it (docs/multi-tenancy.md). Node/Docker only and off unless
 * `MAILFLARE_TENANCY=1`: then the self-hosted server (server/tenancy/) installs a host object on `globalThis`
 * and every request, job, timer and mail session runs inside one tenant's context.
 *
 * This module holds no state of its own on purpose. The server bundle (dist/server.mjs) and Next's route
 * bundles each get their own copy of it, so anything kept at module level here would exist twice; the one
 * shared place is `globalThis.__mailflareTenancy`, which only the server writes.
 *
 * With tenancy off (and on Workers or Vercel) the host object is absent and everything here is a no-op:
 * `TenantMap` behaves as a plain `Map`, `claimMailDomain` does nothing.
 */

/** What the server publishes for the tenant a piece of work runs for. */
export type TenantScope = {
	readonly id: string;
	readonly env: CloudflareEnv;
};

/** The surface `server/tenancy/context.ts` installs. */
export type TenancyHost = {
	/** The tenant of the running request/job, or undefined outside any tenant. */
	current(): TenantScope | undefined;
	/** Records that the current tenant owns a mail domain; throws when another tenant already does. */
	claimMailDomain(tenantId: string, hostname: string): void;
};

declare global {
	var __mailflareTenancy: TenancyHost | undefined;
}

/** Thrown when tenant data or configuration is touched outside any tenant's context. Never answered with a default tenant. */
export class TenantContextError extends Error {
	constructor(what = "tenant data") {
		super(`No tenant in context: ${what} was touched outside a tenant (multi-tenancy is on, so there is no default tenant)`);
		this.name = "TenantContextError";
	}
}

export function isTenancyEnabled(): boolean {
	return globalThis.__mailflareTenancy !== undefined;
}

/** The current tenant; throws in tenancy mode when there is none, and returns undefined when tenancy is off. */
export function currentTenant(what?: string): TenantScope | undefined {
	const host = globalThis.__mailflareTenancy;
	if (!host) return undefined;
	const scope = host.current();
	if (!scope) throw new TenantContextError(what);
	return scope;
}

/**
 * Called where a tenant adds a mail domain (src/lib/domains/service.ts). Enforces that a domain belongs to exactly one
 * tenant: the claim lands in the control store before the domain row is written, and fails when another tenant holds it.
 */
export function claimMailDomain(hostname: string): void {
	const host = globalThis.__mailflareTenancy;
	if (!host) return;
	const scope = currentTenant("a mail domain");
	host.claimMailDomain(scope!.id, hostname);
}

const SINGLE = "";

/** One `Map` per tenant behind the `Map` interface; a plain `Map` when tenancy is off. */
export class TenantMap<K, V> implements Map<K, V> {
	private readonly byTenant = new Map<string, Map<K, V>>();

	private get map(): Map<K, V> {
		const id = isTenancyEnabled() ? currentTenant("a tenant-scoped cache")!.id : SINGLE;
		let map = this.byTenant.get(id);
		if (!map) {
			map = new Map();
			this.byTenant.set(id, map);
		}
		return map;
	}

	get size() { return this.map.size; }
	get(key: K) { return this.map.get(key); }
	has(key: K) { return this.map.has(key); }
	set(key: K, value: V) { this.map.set(key, value); return this; }
	delete(key: K) { return this.map.delete(key); }
	/** Clears the current tenant's entries; `clearAll` drops every tenant's. */
	clear() { this.map.clear(); }
	clearAll() { this.byTenant.clear(); }
	forEach(callback: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown) { this.map.forEach(callback, thisArg); }
	keys() { return this.map.keys(); }
	values() { return this.map.values(); }
	entries() { return this.map.entries(); }
	[Symbol.iterator]() { return this.map[Symbol.iterator](); }
	get [Symbol.toStringTag]() { return "TenantMap"; }
}

/** One `Set` per tenant behind the `Set` interface; a plain `Set` when tenancy is off. */
export class TenantSet<T> implements Set<T> {
	private readonly byTenant = new Map<string, Set<T>>();

	private get set(): Set<T> {
		const id = isTenancyEnabled() ? currentTenant("a tenant-scoped cache")!.id : SINGLE;
		let set = this.byTenant.get(id);
		if (!set) {
			set = new Set();
			this.byTenant.set(id, set);
		}
		return set;
	}

	get size() { return this.set.size; }
	has(value: T) { return this.set.has(value); }
	add(value: T) { this.set.add(value); return this; }
	delete(value: T) { return this.set.delete(value); }
	clear() { this.set.clear(); }
	clearAll() { this.byTenant.clear(); }
	forEach(callback: (value: T, key: T, set: Set<T>) => void, thisArg?: unknown) { this.set.forEach(callback, thisArg); }
	keys() { return this.set.keys(); }
	values() { return this.set.values(); }
	entries() { return this.set.entries(); }
	[Symbol.iterator]() { return this.set[Symbol.iterator](); }
	get [Symbol.toStringTag]() { return "TenantSet"; }
	// ES2024 set methods are not used by the app; delegate them so the interface holds.
	union<U>(other: ReadonlySetLike<U>) { return this.set.union(other); }
	intersection<U>(other: ReadonlySetLike<U>) { return this.set.intersection(other); }
	difference<U>(other: ReadonlySetLike<U>) { return this.set.difference(other); }
	symmetricDifference<U>(other: ReadonlySetLike<U>) { return this.set.symmetricDifference(other); }
	isSubsetOf(other: ReadonlySetLike<unknown>) { return this.set.isSubsetOf(other); }
	isSupersetOf(other: ReadonlySetLike<unknown>) { return this.set.isSupersetOf(other); }
	isDisjointFrom(other: ReadonlySetLike<unknown>) { return this.set.isDisjointFrom(other); }
}

/** A module-level `let` singleton made per tenant: `const slot = new TenantSlot<T>()`, then `slot.value` / `slot.value = x`. */
export class TenantSlot<T> {
	private readonly values = new TenantMap<typeof SINGLE, T>();
	get value(): T | undefined { return this.values.get(SINGLE); }
	set value(next: T | undefined) {
		if (next === undefined) this.values.delete(SINGLE);
		else this.values.set(SINGLE, next);
	}
}
