import { createCipheriv, createDecipheriv, createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { parse as parseDomain } from "tldts";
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
	/**
	 * Moves on every status change. A runtime opened at another generation is stale: the server closes it and opens a
	 * new one (with the current settings), even when `suspend` and `activate` ran back to back between two checks.
	 */
	generation: number;
};

/** Who reserved a mail domain: the operator (CLI, adoption) or the tenant's own app. Only app reservations are released by the app. */
export type DomainSource = "operator" | "app";

/** Why a claim was refused; the app maps these to its own neutral messages. */
export type ClaimRefusal = "taken" | "related-domain" | "related-host";

export type RegistrySnapshot = {
	tenants: Map<string, TenantRecord>;
	hosts: Map<string, string>;
	domains: Map<string, string>;
};

export class RegistryError extends Error {
	constructor(message: string, readonly refusal?: ClaimRefusal) {
		super(message);
		this.name = "RegistryError";
	}
}

/** Equal, or one is a subdomain of the other: such names share a zone, so they must belong to one tenant. */
export function relatedNames(a: string, b: string): boolean {
	return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);
}

/** Default validity of a new setup link, in hours (rc2 B4: was 72). */
export const DEFAULT_SETUP_VALID_HOURS = 24;

const TENANT_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const KEY_CHECK = "mailflare-tenancy-key-check";
/**
 * The name the setup token goes by: the setup cookie, the fragment of the one-time setup link and, refused there, a
 * query parameter (rc2 B4: a query string lands in proxy access logs; a fragment never leaves the browser).
 */
export const SETUP_PARAM_NAME = "__mailflare_setup";
/** The path of the setup link: a static page that posts the token from the link's fragment back to the same path. */
export const SETUP_PATH = "/_mailflare/setup";

/**
 * True for a public suffix (`com.br`, `co.uk`, `github.io`): the embedded Public Suffix List (tldts), private
 * suffixes included, no network. A tenant holding one would block every other tenant's domain under it (rc2 M10).
 */
export function isPublicSuffix(name: string): boolean {
	return parseDomain(name, { allowPrivateDomains: true }).publicSuffix === name;
}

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

/** The associated-data name of a tenant's signing secret; not a variable name, so no setting can collide with it. */
const SIGNING_SECRET_NAME = "\0signing-secret";

function newSigningSecret(): string {
	return Buffer.from(randomBytes(32)).toString("hex");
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
		// rc2 B9: owner-only. A directory made here is 0700; a new control store is created 0600 before SQLite opens it
		// (its -wal and -shm files take the same mode). On Windows the folder's ACLs apply instead.
		mkdirSync(root, { recursive: true, mode: 0o700 });
		const file = join(root, "control.sqlite");
		if (!options?.readonly && !existsSync(file)) closeSync(openSync(file, "a", 0o600));
		this.db = new Database(file, options?.readonly ? { readonly: true } : undefined);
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
		if (!this.db.readonly) this.upgradeSchema();
		this.checkKey();
	}

	/**
	 * Columns added after the first release of the control store. `CREATE TABLE IF NOT EXISTS` leaves an existing
	 * table as it was, so each one is added here when missing; existing rows get the defaults (no setup-link expiry,
	 * generation 0, operator-made domain reservations, a signing secret created on first use).
	 */
	private upgradeSchema(): void {
		const columns = (table: string) => new Set((this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name));
		const tenants = columns("tenants");
		if (!tenants.has("generation")) this.db.exec("ALTER TABLE tenants ADD COLUMN generation INTEGER NOT NULL DEFAULT 0");
		if (!tenants.has("setup_expires_at")) this.db.exec("ALTER TABLE tenants ADD COLUMN setup_expires_at INTEGER");
		if (!tenants.has("signing_secret")) this.db.exec("ALTER TABLE tenants ADD COLUMN signing_secret TEXT");
		if (!columns("tenant_domains").has("source")) this.db.exec("ALTER TABLE tenant_domains ADD COLUMN source TEXT NOT NULL DEFAULT 'operator'");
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
		for (const row of this.db.prepare("SELECT id, status, created_at, setup_token_hash, generation FROM tenants").all() as Array<{ id: string; status: TenantStatus; created_at: number; setup_token_hash: string | null; generation: number }>) {
			tenants.set(row.id, { id: row.id, status: row.status, createdAt: row.created_at, setupPending: !!row.setup_token_hash, generation: row.generation });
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

	/**
	 * Creates a tenant with its own random signing secret. With `setupToken`, its first-run setup is reachable only
	 * through that token until an admin exists, and only until `setupExpiresAt` (epoch ms; null: no expiry).
	 */
	create(id: string, options?: { setupToken?: string | null; setupExpiresAt?: number | null; signingSecret?: string }): void {
		if (!isValidTenantId(id)) throw new RegistryError(`Invalid tenant id "${id}": lower-case letters, digits and dashes, 1 to 40 characters`);
		if (this.db.prepare("SELECT 1 FROM tenants WHERE id = ?").get(id)) throw new RegistryError(`Tenant "${id}" already exists`);
		const secret = options?.signingSecret ?? newSigningSecret();
		this.db.prepare("INSERT INTO tenants (id, status, created_at, setup_token_hash, setup_expires_at, signing_secret) VALUES (?, 'active', ?, ?, ?, ?)").run(
			id,
			Date.now(),
			options?.setupToken ? hashSetupToken(options.setupToken) : null,
			options?.setupToken ? (options.setupExpiresAt ?? null) : null,
			this.encrypt(id, SIGNING_SECRET_NAME, secret),
		);
		this.wrote();
	}

	/** Other tenants' mail domains (and, with `hosts`, HTTP hosts) that are equal to `name`, its parent or its subdomain. */
	private relatedOfOthers(id: string, name: string, table: "tenant_domains" | "tenant_hosts"): string[] {
		const column = table === "tenant_domains" ? "domain" : "host";
		const rows = this.db.prepare(`SELECT ${column} AS name FROM ${table} WHERE tenant_id <> ?`).all(id) as Array<{ name: string }>;
		return rows.map((row) => row.name).filter((other) => relatedNames(other, name));
	}

	/**
	 * Adds an HTTP host. A host another tenant has is refused; so is one equal to, under or above another tenant's
	 * mail domain (`mail.<their domain>` or `mta-sts.<their domain>` would answer for them), unless `force`.
	 */
	addHost(id: string, value: string, options?: { force?: boolean }): string {
		return this.db.transaction(() => {
			this.require(id);
			const host = normalizeHostName(value);
			if (!host) throw new RegistryError(`"${value}" is not a host name`);
			if (isPublicSuffix(host)) throw new RegistryError(`${host} is a public suffix, not a host name of one tenant`);
			const owner = this.db.prepare("SELECT tenant_id FROM tenant_hosts WHERE host = ?").get(host) as { tenant_id: string } | undefined;
			if (owner && owner.tenant_id !== id) throw new RegistryError(`Host ${host} belongs to another tenant`);
			if (!options?.force) {
				const related = this.relatedOfOthers(id, host, "tenant_domains");
				if (related.length) throw new RegistryError(`Host ${host} is, or is under or above, a mail domain of another tenant (${related.join(", ")}); use --force to add it anyway`, "related-domain");
			}
			if (!owner) this.db.prepare("INSERT INTO tenant_hosts (host, tenant_id) VALUES (?, ?)").run(host, id);
			this.wrote();
			return host;
		}).immediate();
	}

	removeHost(id: string, value: string): boolean {
		const host = normalizeHostName(value);
		const removed = !!host && this.db.prepare("DELETE FROM tenant_hosts WHERE host = ? AND tenant_id = ?").run(host, id).changes > 0;
		this.wrote();
		return removed;
	}

	/**
	 * Reserves a mail domain for a tenant. A domain belongs to exactly one tenant (the primary key), and, as inside one
	 * install, a parent or subdomain of another tenant's domain is refused (they share a zone, and the subdomain's
	 * owner would answer logins, autoconfig and mail for it). So is a name equal to, under or above another tenant's
	 * HTTP host: `autoconfig.<domain>` routes to the domain's owner. Only the operator may `force` the last two.
	 * Returns whether this call created the reservation (so a failed app-side add can undo exactly what it did).
	 */
	claimDomainDetailed(id: string, value: string, options?: { source?: DomainSource; force?: boolean }): { domain: string; created: boolean } {
		const source = options?.source ?? "operator";
		return this.db.transaction(() => {
			this.require(id);
			const domain = normalizeHostName(value);
			if (!domain) throw new RegistryError(`"${value}" is not a domain name`);
			// rc2 M10: never, not even with force; a registrable name under it (acme.com.br) is fine.
			if (isPublicSuffix(domain)) throw new RegistryError(`${domain} is a public suffix: it cannot belong to one tenant`);
			const owner = this.db.prepare("SELECT tenant_id, source FROM tenant_domains WHERE domain = ?").get(domain) as { tenant_id: string; source: DomainSource } | undefined;
			if (owner && owner.tenant_id !== id) throw new RegistryError("Domain is already registered", "taken");
			if (owner) {
				// An operator's `domain add` over the tenant's own reservation makes it the operator's (the app no longer releases it).
				if (source === "operator" && owner.source !== "operator") this.db.prepare("UPDATE tenant_domains SET source = 'operator' WHERE domain = ?").run(domain);
				this.wrote();
				return { domain, created: false };
			}
			if (!options?.force) {
				const domains = this.relatedOfOthers(id, domain, "tenant_domains");
				if (domains.length) throw new RegistryError(`Mail domain ${domain} is the parent or a subdomain of a mail domain of another tenant (${domains.join(", ")})`, "related-domain");
				const hosts = this.relatedOfOthers(id, domain, "tenant_hosts");
				if (hosts.length) throw new RegistryError(`Mail domain ${domain} is, or is under or above, an HTTP host of another tenant (${hosts.join(", ")})`, "related-host");
			}
			this.db.prepare("INSERT INTO tenant_domains (domain, tenant_id, source) VALUES (?, ?, ?)").run(domain, id, source);
			this.wrote();
			return { domain, created: true };
		}).immediate();
	}

	/** `claimDomainDetailed`, returning the normalized domain. */
	claimDomain(id: string, value: string, options?: { source?: DomainSource; force?: boolean }): string {
		return this.claimDomainDetailed(id, value, options).domain;
	}

	/**
	 * Releases a tenant's reservation. With `onlyApp`, only one the tenant's app made: the app releasing a domain it
	 * deleted, or undoing a failed add, never drops a reservation the operator made with `create --domain` or `domain add`.
	 */
	releaseDomain(id: string, value: string, options?: { onlyApp?: boolean }): boolean {
		const domain = normalizeHostName(value);
		const removed = !!domain && this.db.prepare(`DELETE FROM tenant_domains WHERE domain = ? AND tenant_id = ?${options?.onlyApp ? " AND source = 'app'" : ""}`).run(domain, id).changes > 0;
		this.wrote();
		return removed;
	}

	/** Whether the registry gives the mail domain to this tenant (any source). False for a name that is not a domain. */
	ownsDomain(id: string, value: string): boolean {
		const domain = normalizeHostName(value);
		if (!domain) return false;
		const row = this.db.prepare("SELECT tenant_id FROM tenant_domains WHERE domain = ?").get(domain) as { tenant_id: string } | undefined;
		return row?.tenant_id === id;
	}

	/** The tenant's reservations that its app made (for reconciling them against the domains its database lists). */
	appDomains(id: string): string[] {
		return (this.db.prepare("SELECT domain FROM tenant_domains WHERE tenant_id = ? AND source = 'app'").all(id) as Array<{ domain: string }>).map((row) => row.domain);
	}

	/** Changes the status; a change moves the generation, so the server replaces a runtime opened before it. */
	setStatus(id: string, status: TenantStatus): void {
		this.require(id);
		this.db.prepare("UPDATE tenants SET status = ?, generation = generation + 1 WHERE id = ? AND status <> ?").run(status, id, status);
		this.wrote();
	}

	/** Checks a setup token in constant time; true only while the tenant's setup is pending and the token has not expired. */
	checkSetupToken(id: string, token: string, now = Date.now()): boolean {
		const row = this.db.prepare("SELECT setup_token_hash, setup_expires_at FROM tenants WHERE id = ?").get(id) as { setup_token_hash: string | null; setup_expires_at: number | null } | undefined;
		if (!row?.setup_token_hash || !token) return false;
		const expected = Buffer.from(row.setup_token_hash, "hex");
		const given = Buffer.from(hashSetupToken(token), "hex");
		const matches = expected.length === given.length && timingSafeEqual(expected, given);
		return matches && (row.setup_expires_at === null || now < row.setup_expires_at);
	}

	/** When the pending setup link expires (epoch ms), or null (no pending link, or one without expiry). */
	setupExpiresAt(id: string): number | null {
		const row = this.db.prepare("SELECT setup_token_hash, setup_expires_at FROM tenants WHERE id = ?").get(id) as { setup_token_hash: string | null; setup_expires_at: number | null } | undefined;
		return row?.setup_token_hash ? row.setup_expires_at : null;
	}

	/** Replaces the setup token of a tenant whose setup is not finished (a lost or expired link); the old token stops working. */
	resetSetupToken(id: string, token: string, expiresAt: number | null = null): void {
		this.require(id);
		this.db.prepare("UPDATE tenants SET setup_token_hash = ?, setup_expires_at = ? WHERE id = ?").run(hashSetupToken(token), expiresAt, id);
		this.wrote();
	}

	/** The setup token stops working once the tenant has an admin (the server calls this when it sees one). */
	finishSetup(id: string): void {
		this.db.prepare("UPDATE tenants SET setup_token_hash = NULL, setup_expires_at = NULL WHERE id = ?").run(id);
		this.wrote();
	}

	/**
	 * The tenant's signing secret: what `getServerSecret` returns for it in tenancy mode (OIDC state, undo tokens,
	 * calendar confirmations, the forwarding-loop marker). Random per tenant, encrypted at rest, never shown by the
	 * CLI. A tenant created before secrets existed gets one on first use.
	 */
	signingSecret(id: string): string {
		const row = this.db.prepare("SELECT signing_secret FROM tenants WHERE id = ?").get(id) as { signing_secret: string | null } | undefined;
		if (!row) throw new RegistryError(`No tenant "${id}"`);
		if (row.signing_secret) return this.decrypt(id, SIGNING_SECRET_NAME, row.signing_secret);
		const secret = newSigningSecret();
		this.setSigningSecret(id, secret);
		return secret;
	}

	/** Sets the signing secret (adoption keeps the install's own, so tokens it issued stay valid). */
	setSigningSecret(id: string, secret: string): void {
		this.require(id);
		this.db.prepare("UPDATE tenants SET signing_secret = ? WHERE id = ?").run(this.encrypt(id, SIGNING_SECRET_NAME, secret), id);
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
