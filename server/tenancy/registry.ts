import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { isTenantConfigurable } from "./env-vars";

/**
 * The control store: which tenants exist, the HTTP hosts and mail domains each one owns, its status and its
 * configuration. It lives in `<DATA_DIR>/control.sqlite`, outside every tenant, and follows the queue store's
 * pattern (server/runtime/queue.ts): its own file, its own schema created on open, no migrations runner.
 *
 * Configuration values are encrypted at rest (AES-256-GCM) with a key derived from `MAILFLARE_TENANCY_KEY`; the
 * tenant id and variable name are the associated data, so a value copied to another row or tenant does not decrypt.
 * The CLI (server/tenancy/cli.ts) writes this file while the server runs; the server notices through
 * `PRAGMA data_version` (see `changed()`), so host, domain and status changes apply at once.
 */
export type TenantStatus = "active" | "suspended";

export type TenantRecord = {
	id: string;
	status: TenantStatus;
	createdAt: number;
	/** True until the tenant's first admin account exists, when created with a setup token. */
	setupPending: boolean;
};

export type RegistrySnapshot = {
	tenants: Map<string, TenantRecord>;
	hosts: Map<string, string>;
	domains: Map<string, string>;
};

export class RegistryError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RegistryError";
	}
}

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const KEY_CHECK = "mailflare-tenancy-key-check";
/** The query parameter of a tenant's one-time setup link. */
export const SETUP_PARAM_NAME = "__mailflare_setup";

export function isValidTenantId(id: string): boolean {
	return TENANT_ID.test(id);
}

/**
 * A host name as it is compared everywhere: lower case, no port, no trailing dot, IDN already in ASCII. Returns null
 * for anything that is not a plain DNS name (an IP literal, a path, an empty label), so such a Host never matches.
 */
export function normalizeHostName(value: string | null | undefined): string | null {
	if (typeof value !== "string") return null;
	let host = value.trim().toLowerCase();
	if (!host || host.length > 260) return null;
	if (host.startsWith("[")) return null;
	const colon = host.indexOf(":");
	if (colon >= 0) {
		if (!/^\d{1,5}$/.test(host.slice(colon + 1))) return null;
		host = host.slice(0, colon);
	}
	if (host.endsWith(".")) host = host.slice(0, -1);
	if (!host || host.length > 253) return null;
	const labels = host.split(".");
	if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
	if (/^\d+$/.test(labels.at(-1)!)) return null;
	return host;
}

function deriveKey(secret: string): Buffer {
	return createHash("sha256").update(`mailflare-tenancy\0${secret}`).digest();
}

export function hashSetupToken(token: string): string {
	return createHash("sha256").update(token).digest("hex");
}

export class TenantRegistry {
	readonly db: Database.Database;
	private readonly key: Buffer;
	private dataVersion = -1;
	private localWrites = 0;

	constructor(readonly root: string, secret: string | undefined, options?: { readonly?: boolean }) {
		if (!secret || secret.trim().length < 32) throw new RegistryError("MAILFLARE_TENANCY_KEY must be set to at least 32 characters (it encrypts tenant secrets in control.sqlite)");
		this.key = deriveKey(secret.trim());
		mkdirSync(root, { recursive: true });
		this.db = new Database(join(root, "control.sqlite"), options?.readonly ? { readonly: true } : undefined);
		this.db.pragma("journal_mode = WAL");
		this.db.pragma("synchronous = FULL");
		this.db.pragma("busy_timeout = 5000");
		this.db.pragma("foreign_keys = ON");
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS tenants (
				id TEXT PRIMARY KEY,
				status TEXT NOT NULL CHECK (status IN ('active', 'suspended')),
				created_at INTEGER NOT NULL,
				setup_token_hash TEXT
			);
			CREATE TABLE IF NOT EXISTS tenant_hosts (
				host TEXT PRIMARY KEY,
				tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS tenant_domains (
				domain TEXT PRIMARY KEY,
				tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE
			);
			CREATE TABLE IF NOT EXISTS tenant_config (
				tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
				name TEXT NOT NULL,
				value TEXT NOT NULL,
				PRIMARY KEY (tenant_id, name)
			);
			CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
		`);
		this.checkKey();
	}

	close(): void {
		this.db.close();
	}

	/** The data directory of a tenant: a complete single-tenant DATA_DIR of its own. */
	tenantDir(id: string): string {
		if (!isValidTenantId(id)) throw new RegistryError(`Invalid tenant id "${id}"`);
		return join(this.root, "tenants", id);
	}

	/** A wrong key is found at open, not when the first secret fails to decrypt mid-request. */
	private checkKey(): void {
		const row = this.db.prepare("SELECT value FROM meta WHERE name = 'key_check'").get() as { value: string } | undefined;
		if (!row) {
			if (!this.db.readonly) this.db.prepare("INSERT INTO meta (name, value) VALUES ('key_check', ?)").run(this.encrypt("", "key_check", KEY_CHECK));
			return;
		}
		let plain: string | null = null;
		try {
			plain = this.decrypt("", "key_check", row.value);
		} catch {
			plain = null;
		}
		if (plain !== KEY_CHECK) throw new RegistryError("MAILFLARE_TENANCY_KEY does not match the key control.sqlite was created with");
	}

	private encrypt(tenantId: string, name: string, plain: string): string {
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.key, iv);
		cipher.setAAD(Buffer.from(`${tenantId}\0${name}`));
		const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
		// Buffer.from: the Workers types in this project do not know Buffer's own toString(encoding).
		const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
		return `v1:${text(iv)}:${text(cipher.getAuthTag())}:${text(data)}`;
	}

	private decrypt(tenantId: string, name: string, stored: string): string {
		const [version, iv, tag, data] = stored.split(":");
		if (version !== "v1" || !iv || !tag || data === undefined) throw new RegistryError("Unreadable configuration value");
		const decipher = createDecipheriv("aes-256-gcm", this.key, Buffer.from(iv, "base64"));
		decipher.setAAD(Buffer.from(`${tenantId}\0${name}`));
		decipher.setAuthTag(Buffer.from(tag, "base64"));
		return Buffer.concat([decipher.update(Buffer.from(data, "base64")), decipher.final()]).toString("utf8");
	}

	/** True when this or another connection (the CLI) committed since the last call. */
	changed(): boolean {
		// data_version only moves for other connections' commits; this connection's own writes are counted in localWrites.
		const version = (this.db.pragma("data_version", { simple: true }) as number) + this.localWrites;
		if (version === this.dataVersion) return false;
		this.dataVersion = version;
		return true;
	}

	private wrote(): void {
		this.localWrites += 1;
	}

	snapshot(): RegistrySnapshot {
		const tenants = new Map<string, TenantRecord>();
		for (const row of this.db.prepare("SELECT id, status, created_at, setup_token_hash FROM tenants").all() as Array<{ id: string; status: TenantStatus; created_at: number; setup_token_hash: string | null }>) {
			tenants.set(row.id, { id: row.id, status: row.status, createdAt: row.created_at, setupPending: !!row.setup_token_hash });
		}
		const hosts = new Map((this.db.prepare("SELECT host, tenant_id FROM tenant_hosts").all() as Array<{ host: string; tenant_id: string }>).map((row) => [row.host, row.tenant_id]));
		const domains = new Map((this.db.prepare("SELECT domain, tenant_id FROM tenant_domains").all() as Array<{ domain: string; tenant_id: string }>).map((row) => [row.domain, row.tenant_id]));
		return { tenants, hosts, domains };
	}

	get(id: string): TenantRecord | null {
		return this.snapshot().tenants.get(id) ?? null;
	}

	list(): Array<TenantRecord & { hosts: string[]; domains: string[] }> {
		const { tenants, hosts, domains } = this.snapshot();
		return [...tenants.values()].sort((a, b) => a.id.localeCompare(b.id)).map((tenant) => ({
			...tenant,
			hosts: [...hosts].filter(([, id]) => id === tenant.id).map(([host]) => host).sort(),
			domains: [...domains].filter(([, id]) => id === tenant.id).map(([domain]) => domain).sort(),
		}));
	}

	private require(id: string): void {
		if (!this.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(id)) throw new RegistryError(`No tenant "${id}"`);
	}

	/** Creates a tenant. With `setupToken`, its first-run setup is reachable only through that token until an admin exists. */
	create(id: string, options?: { setupToken?: string | null }): void {
		if (!isValidTenantId(id)) throw new RegistryError(`Invalid tenant id "${id}": lower-case letters, digits and dashes, 1 to 40 characters`);
		if (this.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(id)) throw new RegistryError(`Tenant "${id}" already exists`);
		this.db.prepare("INSERT INTO tenants (id, status, created_at, setup_token_hash) VALUES (?, 'active', ?, ?)").run(id, Date.now(), options?.setupToken ? hashSetupToken(options.setupToken) : null);
		this.wrote();
	}

	addHost(id: string, value: string): string {
		this.require(id);
		const host = normalizeHostName(value);
		if (!host) throw new RegistryError(`"${value}" is not a host name`);
		const owner = this.db.prepare("SELECT tenant_id FROM tenant_hosts WHERE host = ?").get(host) as { tenant_id: string } | undefined;
		if (owner && owner.tenant_id !== id) throw new RegistryError(`Host ${host} belongs to another tenant`);
		if (!owner) this.db.prepare("INSERT INTO tenant_hosts (host, tenant_id) VALUES (?, ?)").run(host, id);
		this.wrote();
		return host;
	}

	removeHost(id: string, value: string): boolean {
		const host = normalizeHostName(value);
		const removed = !!host && this.db.prepare("DELETE FROM tenant_hosts WHERE host = ? AND tenant_id = ?").run(host, id).changes > 0;
		this.wrote();
		return removed;
	}

	/** A mail domain belongs to exactly one tenant: the primary key enforces it, and this says which tenant holds it. */
	claimDomain(id: string, value: string): string {
		this.require(id);
		const domain = normalizeHostName(value);
		if (!domain) throw new RegistryError(`"${value}" is not a domain name`);
		const result = this.db.prepare("INSERT INTO tenant_domains (domain, tenant_id) VALUES (?, ?) ON CONFLICT (domain) DO NOTHING").run(domain, id);
		if (result.changes === 0) {
			const owner = this.db.prepare("SELECT tenant_id FROM tenant_domains WHERE domain = ?").get(domain) as { tenant_id: string };
			if (owner.tenant_id !== id) throw new RegistryError("Domain is already registered");
		}
		this.wrote();
		return domain;
	}

	releaseDomain(id: string, value: string): boolean {
		const domain = normalizeHostName(value);
		const removed = !!domain && this.db.prepare("DELETE FROM tenant_domains WHERE domain = ? AND tenant_id = ?").run(domain, id).changes > 0;
		this.wrote();
		return removed;
	}

	setStatus(id: string, status: TenantStatus): void {
		this.require(id);
		this.db.prepare("UPDATE tenants SET status = ? WHERE id = ?").run(status, id);
		this.wrote();
	}

	/** Checks a setup token in constant time; true only while the tenant's setup is pending. */
	checkSetupToken(id: string, token: string): boolean {
		const row = this.db.prepare("SELECT setup_token_hash FROM tenants WHERE id = ?").get(id) as { setup_token_hash: string | null } | undefined;
		if (!row?.setup_token_hash || !token) return false;
		const expected = Buffer.from(row.setup_token_hash, "hex");
		const given = Buffer.from(hashSetupToken(token), "hex");
		return expected.length === given.length && timingSafeEqual(expected, given);
	}

	/** Replaces the setup token of a tenant whose setup is not finished (a lost link). */
	resetSetupToken(id: string, token: string): void {
		this.require(id);
		this.db.prepare("UPDATE tenants SET setup_token_hash = ? WHERE id = ?").run(hashSetupToken(token), id);
		this.wrote();
	}

	/** The setup token stops working once the tenant has an admin (the server calls this when it sees one). */
	finishSetup(id: string): void {
		this.db.prepare("UPDATE tenants SET setup_token_hash = NULL WHERE id = ?").run(id);
		this.wrote();
	}

	setConfig(id: string, name: string, value: string | null): void {
		this.require(id);
		if (!isTenantConfigurable(name)) throw new RegistryError(`${name} is not a per-tenant setting (see docs/multi-tenancy.md)`);
		if (value === null || value === "") this.db.prepare("DELETE FROM tenant_config WHERE tenant_id = ? AND name = ?").run(id, name);
		else this.db.prepare("INSERT INTO tenant_config (tenant_id, name, value) VALUES (?, ?, ?) ON CONFLICT (tenant_id, name) DO UPDATE SET value = excluded.value").run(id, name, this.encrypt(id, name, value));
		this.wrote();
	}

	/** The tenant's configuration, decrypted. */
	config(id: string): Record<string, string> {
		const out: Record<string, string> = {};
		for (const row of this.db.prepare("SELECT name, value FROM tenant_config WHERE tenant_id = ?").all(id) as Array<{ name: string; value: string }>) {
			out[row.name] = this.decrypt(id, row.name, row.value);
		}
		return out;
	}

	configNames(id: string): string[] {
		return (this.db.prepare("SELECT name FROM tenant_config WHERE tenant_id = ? ORDER BY name").all(id) as Array<{ name: string }>).map((row) => row.name);
	}

	/** Removes the tenant from the registry (hosts, domains, configuration). The caller deals with its data directory. */
	delete(id: string): void {
		this.require(id);
		this.db.prepare("DELETE FROM tenants WHERE id = ?").run(id);
		this.wrote();
	}
}
