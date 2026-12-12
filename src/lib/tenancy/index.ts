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
	/** The tenant's own random signing secret (control store), which `getServerSecret` returns in tenancy mode. */
	readonly signingSecret?: string;
};

/** The surface `server/tenancy/context.ts` installs. */
export type TenancyHost = {
	/** The tenant of the running request/job, or undefined outside any tenant. */
	current(): TenantScope | undefined;
	/**
	 * Checks that the tenant may add a mail domain; throws (one neutral message) unless the registry already gives it the
	 * domain. rc2 A5: the app never reserves a domain on its own, the operator does (`tenancy-cli domain add`). Returns
	 * true when this call made a reservation (never, since rc2; kept so a failed add releases only what it made).
	 */
	claimMailDomain(tenantId: string, hostname: string): boolean | void;
	/** Releases a reservation the tenant's app made (never one the operator made). */
	releaseMailDomain?(tenantId: string, hostname: string): void;
	/** Whether the registry gives the mail domain to the tenant (rc2 M10: the send path and restores check it). */
	ownsMailDomain?(tenantId: string, hostname: string): boolean;
};

declare global {
	var __mailflareTenancy: TenancyHost | undefined;
}

/** Thrown when tenant data or configuration is touched outside any tenant's context. Never answered with a default tenant. */
export class TenantContextError extends Error {
	constructor(what = "tenant data") {
		super(`No tenant in context: ${what} was touched outside a tenant (multi-tenancy is on, so there is no default tenant)`);
		this.name = "TenantContextError";
		// Logged where it is made: a caller that catches and swallows it still leaves a trace (it is always a bug).
		console.error(`[tenancy] TenantContextError: ${this.stack ?? this.message}`);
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
 * Called where a tenant adds a mail domain (src/lib/domains/service.ts), before the domain row is written. In tenancy
 * mode it fails unless the registry already gives the domain to the current tenant (rc2 A5).
 */
export function claimMailDomain(hostname: string): boolean {
	const host = globalThis.__mailflareTenancy;
	if (!host) return false;
	const scope = currentTenant("a mail domain");
	return host.claimMailDomain(scope!.id, hostname) === true;
}

/**
 * Called where a tenant's domain goes away (src/lib/domains/service.ts), and where an add fails after
 * `claimMailDomain` reserved the name: the reservation is released so another tenant can use the name. A reservation
 * the operator made (CLI) stays. No-op with tenancy off.
 */
export function releaseMailDomain(hostname: string): void {
	const host = globalThis.__mailflareTenancy;
	if (!host) return;
	const scope = currentTenant("a mail domain");
	host.releaseMailDomain?.(scope!.id, hostname);
}

/**
 * Whether the current tenant may use a mail domain: true with tenancy off; in tenancy mode, only when the registry
 * gives the domain to the current tenant. A domain row alone (restored from a backup, left by an older version)
 * does not count (rc2 M10).
 */
export function tenantOwnsMailDomain(hostname: string): boolean {
	const host = globalThis.__mailflareTenancy;
	if (!host) return true;
	const scope = currentTenant("a mail domain");
	return host.ownsMailDomain ? host.ownsMailDomain(scope!.id, hostname) === true : false;
}

/**
 * The current tenant's signing secret in tenancy mode, or undefined with tenancy off (and on Workers and Vercel),
 * where the install's own derivation applies unchanged. Two tenants never share it, whatever values the operator
 * gave their `CF_TOKEN` or `INBOUND_WEBHOOK_SECRET`.
 */
export function tenantSigningSecret(): string | undefined {
	if (!isTenancyEnabled()) return undefined;
	const secret = currentTenant("the signing secret")!.signingSecret;
	if (!secret) throw new TenantContextError("the signing secret");
	return secret;
}

/**
 * For handlers of routes that act on the whole process, not on one install (docs/multi-tenancy.md, "What a tenant
 * admin cannot do"): a plain 404 in tenancy mode, as if the route did not exist; null otherwise. Listed in
 * `server/tenancy/admin-routes.tsv`; `tests/tenancy-admin-routes.test.mjs` makes every admin route be classified.
 */
export function refuseInTenancy(): Response | null {
	if (!isTenancyEnabled()) return null;
	return new Response(JSON.stringify({ error: "Not found" }), { status: 404, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

const SINGLE = "";

/**
 * The entries of each tenant are kept by the tenant's scope object, not by its id (rc2 B9). The manager makes a new
 * scope every time it opens a tenant's runtime, so a tenant deleted and created again with the same id (or suspended
 * and reactivated) starts empty, and a closed runtime's entries go with its scope.
 */
type ScopeKey = TenantScope;

/** One `Map` per tenant behind the `Map` interface; a plain `Map` when tenancy is off. */
export class TenantMap<K, V> implements Map<K, V> {
	private byTenant = new WeakMap<ScopeKey, Map<K, V>>();
	private single: Map<K, V> | undefined;

	private get map(): Map<K, V> {
		if (!isTenancyEnabled()) return (this.single ??= new Map());
		const scope = currentTenant("a tenant-scoped cache")!;
		let map = this.byTenant.get(scope);
		if (!map) {
			map = new Map();
			this.byTenant.set(scope, map);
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
	clearAll() { this.byTenant = new WeakMap(); this.single = undefined; }
	forEach(callback: (value: V, key: K, map: Map<K, V>) => void, thisArg?: unknown) { this.map.forEach(callback, thisArg); }
	keys() { return this.map.keys(); }
	values() { return this.map.values(); }
	entries() { return this.map.entries(); }
	[Symbol.iterator]() { return this.map[Symbol.iterator](); }
	get [Symbol.toStringTag]() { return "TenantMap"; }
}

/** One `Set` per tenant behind the `Set` interface; a plain `Set` when tenancy is off. */
export class TenantSet<T> implements Set<T> {
	private byTenant = new WeakMap<ScopeKey, Set<T>>();
	private single: Set<T> | undefined;

	private get set(): Set<T> {
		if (!isTenancyEnabled()) return (this.single ??= new Set());
		const scope = currentTenant("a tenant-scoped cache")!;
		let set = this.byTenant.get(scope);
		if (!set) {
			set = new Set();
			this.byTenant.set(scope, set);
		}
		return set;
	}

	get size() { return this.set.size; }
	has(value: T) { return this.set.has(value); }
	add(value: T) { this.set.add(value); return this; }
	delete(value: T) { return this.set.delete(value); }
	clear() { this.set.clear(); }
	clearAll() { this.byTenant = new WeakMap(); this.single = undefined; }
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
