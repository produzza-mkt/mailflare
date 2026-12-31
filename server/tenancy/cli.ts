import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { dropCopies, restoreCopies } from "./attachment-copies";
import { envScope, isTenantConfigurable } from "./env-vars";
import { DEFAULT_SETUP_VALID_HOURS, RegistryError, SETUP_PARAM_NAME, SETUP_PATH, TenantRegistry, normalizeHostName } from "./registry";

/**
 * The tenant control plane: `node dist/tenancy-cli.mjs <command>` (in the image: `docker exec <container> node
 * dist/tenancy-cli.mjs ...`). It edits `<DATA_DIR>/control.sqlite`; a running server picks host, domain and status
 * changes up at once and configuration changes when the tenant's runtime is opened again. See docs/multi-tenancy.md.
 */
const USAGE = `Usage: tenancy-cli <command>

  list                                   tenants, status, hosts and mail domains
  create <id> --host <host> [--host ...] [--domain <domain> ...] [--open-setup] [--setup-valid <hours>] [--force]
                                         new tenant; prints a one-time setup link, valid 24 h unless --setup-valid
                                         says otherwise (no link with --open-setup)
  setup-link <id> --host <host> [--valid <hours>]
                                         a new setup link (the previous one stops working), while the tenant has no admin
  host add|remove <id> <host> [--force]  HTTP host names that reach the tenant
  domain add|remove <id> <domain> [--force]
                                         mail domains (IMAP/SMTP logins and inbound mail); one tenant per domain, and
                                         no parent/subdomain of another tenant's domain or host unless --force; a
                                         tenant's app can add only domains assigned to it here; never a public suffix
  suspend <id> | activate <id>           suspended: HTTP 503, sessions closed, inbound mail deferred, jobs stopped;
                                         activate starts a fresh runtime with the current settings
  config list <id>                       names of the tenant's settings (values are never printed)
  config set <id> NAME=value [...]       per-tenant settings (docs/multi-tenancy.md lists which)
  config unset <id> NAME [...]
  config export <id> --out <file>        the tenant's settings, decrypted, as an env file (created new, owner-only)
  adopt <id> --host <host> [--host ...] [--import-env] [--force]
                                         turn this DATA_DIR's single-tenant install into tenant <id> (server stopped)
  outbound <id>                          outbound usage (today, this month), quota readings, open alerts and the retry queue (JSON)
  attachments drop-copies|restore-copies <id> [--apply]
                                         removes attachment copies the stored original already holds, or writes them
                                         again (needed before going back to an older image); without --apply it only
                                         counts; --apply needs the tenant suspended
  delete <id> --confirm <id> [--purge]   remove a suspended tenant; its data moves to DATA_DIR/deleted/ unless --purge

Environment: DATA_DIR (default ./data), MAILFLARE_TENANCY_KEY (required, same as the server's).`;

/** Entries of DATA_DIR that belong to tenancy itself; everything else in a single-tenant DATA_DIR is that install's data. */
const OWN_ENTRIES = new Set(["control.sqlite", "control.sqlite-wal", "control.sqlite-shm", "tenants", "deleted"]);

export type CliIo = { out: (line: string) => void; err: (line: string) => void; env: Record<string, string | undefined> };

function flagValues(args: string[], name: string): string[] {
	const values: string[] = [];
	for (let index = 0; index < args.length; index += 1) {
		if (args[index] === name && args[index + 1] !== undefined) values.push(args[index + 1]);
	}
	return values;
}

/** rc2 B4: the token goes in the fragment, which browsers never send, so it stays out of proxy access logs. */
function setupLink(host: string, token: string): string {
	return `https://${host}${SETUP_PATH}#${SETUP_PARAM_NAME}=${token}`;
}

/** A setup link's validity from `--setup-valid` / `--valid` (hours, fractions allowed), or the default; null when not a positive number. */
function validHours(args: string[], flag: string): number | null {
	const given = flagValues(args, flag)[0];
	if (given === undefined) return DEFAULT_SETUP_VALID_HOURS;
	const hours = Number(given);
	return Number.isFinite(hours) && hours > 0 ? hours : null;
}

function expiryText(expiresAt: number): string {
	return new Date(expiresAt).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * One `NAME=value` line of an env file that Node's `--env-file`, dotenv and Docker Compose read back as the same value.
 * Plain values stay bare; others are single-quoted (taken literally everywhere); a value with a single quote is
 * double-quoted, or backtick-quoted when it has double quotes too. Null when no quoting keeps it intact (the caller
 * reports the name, and the value must be set by hand).
 */
export function envFileLine(name: string, value: string): string | null {
	if (/^[A-Za-z0-9_./:@%+,=-]*$/.test(value)) return `${name}=${value}`;
	if (value.includes("\n") || value.includes("\r")) return null;
	if (!value.includes("'")) return `${name}='${value}'`;
	if (!value.includes('"') && !value.includes("\\") && !value.includes("$")) return `${name}="${value}"`;
	if (!value.includes("`")) return `${name}=\`${value}\``;
	return null;
}

/** Runs one CLI command; returns the exit code. Exported for tests. */
export function runCli(argv: string[], io: CliIo): number {
	const [command, ...args] = argv;
	if (!command || command === "help" || command === "--help") {
		io.out(USAGE);
		return command ? 0 : 1;
	}
	const root = resolve(io.env.DATA_DIR?.trim() || "./data");
	let registry: TenantRegistry;
	try {
		registry = new TenantRegistry(root, io.env.MAILFLARE_TENANCY_KEY);
	} catch (error) {
		io.err(error instanceof Error ? error.message : String(error));
		return 2;
	}
	try {
		return dispatch(registry, root, command, args, io);
	} catch (error) {
		if (error instanceof RegistryError) {
			io.err(error.message);
			return 1;
		}
		throw error;
	} finally {
		registry.close();
	}
}

function dispatch(registry: TenantRegistry, root: string, command: string, args: string[], io: CliIo): number {
	const id = args[0];
	switch (command) {
		case "list": {
			const tenants = registry.list();
			if (!tenants.length) io.out("No tenants.");
			for (const tenant of tenants) {
				io.out(`${tenant.id}\t${tenant.status}${tenant.setupPending ? " (setup pending)" : ""}\thosts: ${tenant.hosts.join(", ") || "-"}\tdomains: ${tenant.domains.join(", ") || "-"}`);
			}
			return 0;
		}
		case "create": {
			const hosts = flagValues(args, "--host");
			if (!id || id.startsWith("--") || !hosts.length) return usage(io, "create needs an id and at least one --host");
			const openSetup = args.includes("--open-setup");
			const force = args.includes("--force");
			const hours = validHours(args, "--setup-valid");
			if (hours === null) return usage(io, "--setup-valid takes a positive number of hours");
			const token = openSetup ? null : Buffer.from(randomBytes(24)).toString("base64url");
			const expiresAt = Date.now() + Math.round(hours * 3_600_000);
			const transaction = registry.db.transaction(() => {
				registry.create(id, { setupToken: token, setupExpiresAt: token ? expiresAt : null });
				for (const host of hosts) registry.addHost(id, host, { force });
				for (const domain of flagValues(args, "--domain")) registry.claimDomain(id, domain, { source: "operator", force });
			});
			transaction.immediate();
			mkdirSync(registry.tenantDir(id), { recursive: true, mode: 0o700 });
			io.out(`Created tenant ${id}.`);
			if (token) io.out(`One-time setup link (works until the first admin exists; expires ${expiryText(expiresAt)}): ${setupLink(normalizeHostName(hosts[0])!, token)}`);
			else io.out(`Setup is open: the first visitor of https://${normalizeHostName(hosts[0])}/setup becomes its admin.`);
			return 0;
		}
		case "setup-link": {
			const host = flagValues(args, "--host")[0];
			if (!id || !host) return usage(io, "setup-link needs an id and --host");
			const record = registry.get(id);
			if (!record) throw new RegistryError(`No tenant "${id}"`);
			const hours = validHours(args, "--valid");
			if (hours === null) return usage(io, "--valid takes a positive number of hours");
			const token = Buffer.from(randomBytes(24)).toString("base64url");
			const expiresAt = Date.now() + Math.round(hours * 3_600_000);
			registry.resetSetupToken(id, token, expiresAt);
			io.out(`One-time setup link (replaces the previous one; works until the first admin exists, the server ignores it once one does; expires ${expiryText(expiresAt)}): ${setupLink(normalizeHostName(host) ?? host, token)}`);
			return 0;
		}
		case "host":
		case "domain": {
			const [action, tenantId, value] = args;
			if (!tenantId || !value || (action !== "add" && action !== "remove")) return usage(io, `${command} add|remove <id> <${command}>`);
			if (command === "host") {
				if (action === "add") io.out(`Host ${registry.addHost(tenantId, value, { force: args.includes("--force") })} now reaches tenant ${tenantId}.`);
				else io.out(registry.removeHost(tenantId, value) ? `Host removed.` : `Tenant ${tenantId} has no such host.`);
			} else {
				if (action === "add") io.out(`Mail domain ${registry.claimDomain(tenantId, value, { source: "operator", force: args.includes("--force") })} now belongs to tenant ${tenantId}.`);
				else io.out(registry.releaseDomain(tenantId, value) ? `Mail domain released.` : `Tenant ${tenantId} has no such domain.`);
			}
			return 0;
		}
		case "suspend":
		case "activate": {
			if (!id) return usage(io, `${command} <id>`);
			registry.setStatus(id, command === "suspend" ? "suspended" : "active");
			io.out(command === "suspend"
				? `Tenant ${id} is suspended. The server closes its sessions and runtime within about 5 seconds.`
				: `Tenant ${id} is active. The server starts a fresh runtime with its current settings within about 5 seconds, or on its first request.`);
			return 0;
		}
		case "config": {
			const [action, tenantId, ...rest] = args;
			if (!tenantId || !["list", "set", "unset", "export"].includes(action)) return usage(io, "config list|set|unset|export <id> ...");
			if (action === "export") return exportConfig(registry, tenantId, args, io);
			if (action === "list") {
				if (!registry.get(tenantId)) throw new RegistryError(`No tenant "${tenantId}"`);
				const names = registry.configNames(tenantId);
				io.out(names.length ? names.join("\n") : "No settings.");
				return 0;
			}
			if (!rest.length) return usage(io, `config ${action} <id> NAME${action === "set" ? "=value" : ""}`);
			const changes: Array<[string, string | null]> = [];
			for (const item of rest) {
				const index = item.indexOf("=");
				if (action === "set" && index <= 0) return usage(io, `config set takes NAME=value, got "${item}"`);
				changes.push(action === "set" ? [item.slice(0, index), item.slice(index + 1)] : [item, null]);
			}
			// All or nothing: one name that is not per tenant leaves the configuration unchanged.
			registry.db.transaction(() => {
				for (const [name, value] of changes) registry.setConfig(tenantId, name, value);
			})();
			io.out(`Saved. Settings apply when the tenant's runtime is opened again: restart the server, or suspend and activate the tenant.`);
			return 0;
		}
		case "adopt":
			return adopt(registry, root, id, args, io);
		case "outbound":
			if (!id) return usage(io, "outbound <id>");
			return outboundReport(registry, id, io);
		case "attachments": {
			const [action, tenantId] = args;
			if (!tenantId || (action !== "drop-copies" && action !== "restore-copies")) return usage(io, "attachments drop-copies|restore-copies <id> [--apply]");
			const record = registry.get(tenantId);
			if (!record) throw new RegistryError(`No tenant "${tenantId}"`);
			const apply = args.includes("--apply");
			if (apply && record.status !== "suspended") throw new RegistryError(`Suspend tenant ${tenantId} first and wait 5 seconds (its server must not use the files meanwhile)`);
			const report = (action === "drop-copies" ? dropCopies : restoreCopies)(registry.tenantDir(tenantId), { apply });
			io.out(JSON.stringify({ tenant: tenantId, action, applied: apply, ...report }, null, 2));
			// An attachment left without its copy would not open in an older image.
			return action === "restore-copies" && report.replaced !== report.checked ? 1 : 0;
		}
		case "delete": {
			if (!id || flagValues(args, "--confirm")[0] !== id) return usage(io, "delete <id> --confirm <id> (the id twice, on purpose)");
			const record = registry.get(id);
			if (!record) throw new RegistryError(`No tenant "${id}"`);
			if (record.status !== "suspended") throw new RegistryError(`Suspend tenant ${id} first (delete is separate from suspend, on purpose)`);
			const dir = registry.tenantDir(id);
			registry.delete(id);
			if (existsSync(dir)) {
				if (args.includes("--purge")) {
					rmSync(dir, { recursive: true, force: true });
					io.out(`Tenant ${id} deleted, data removed.`);
				} else {
					const target = join(root, "deleted", `${id}-${new Date().toISOString().replace(/[:.]/g, "-")}`);
					mkdirSync(join(root, "deleted"), { recursive: true, mode: 0o700 });
					renameSync(dir, target);
					io.out(`Tenant ${id} deleted. Its data was moved to ${target}.`);
				}
			} else io.out(`Tenant ${id} deleted.`);
			return 0;
		}
		default:
			return usage(io, `Unknown command "${command}"`);
	}
}

/**
 * Writes the tenant's settings, decrypted, as an env file for a single-tenant install of the same data directory
 * (docs/multi-tenancy.md, "Moving a tenant to its own server"). Never to standard output: the file is created new
 * (an existing file is not overwritten) and readable by its owner only (mode 0600; on Windows the folder's ACLs apply).
 */
function exportConfig(registry: TenantRegistry, id: string, args: string[], io: CliIo): number {
	const out = flagValues(args, "--out")[0];
	if (!out) return usage(io, "config export <id> --out <file> (the values are secrets: they are written to a new file, never printed)");
	if (!registry.get(id)) throw new RegistryError(`No tenant "${id}"`);
	const config = registry.config(id);
	const lines = [`# Settings of tenant ${id}, exported ${new Date().toISOString()}. Secrets: keep this file private and delete it once used.`];
	const skipped: string[] = [];
	for (const name of Object.keys(config).sort()) {
		const line = envFileLine(name, config[name]);
		if (line === null) skipped.push(name);
		else lines.push(line);
	}
	let fd: number;
	try {
		fd = openSync(resolve(out), "wx", 0o600);
	} catch (error) {
		throw new RegistryError(`Could not create ${out}: ${(error as NodeJS.ErrnoException).code === "EEXIST" ? "it already exists (choose a new file)" : error instanceof Error ? error.message : String(error)}`);
	}
	try {
		writeSync(fd, `${lines.join("\n")}\n`);
	} finally {
		closeSync(fd);
	}
	io.out(`Wrote ${lines.length - 1} setting(s) of tenant ${id} to ${resolve(out)}.`);
	if (skipped.length) io.err(`Not written, their values cannot be quoted safely in an env file: ${skipped.join(", ")}. Set them by hand.`);
	// The tenant's signing secret goes where a single-tenant install keeps its generated one, inside the data directory
	// that moves with it, so links and tokens the tenant issued keep verifying after the move.
	const secretFile = join(registry.tenantDir(id), "blobs", "config", "signing-secret");
	mkdirSync(dirname(secretFile), { recursive: true });
	writeFileSync(secretFile, registry.signingSecret(id), { mode: 0o600 });
	const overriding = ["CF_TOKEN", "CF_API_KEY", "INBOUND_WEBHOOK_SECRET"].filter((name) => config[name]);
	io.out(overriding.length
		? `Signing secret: written to ${secretFile}, but the install signs with ${overriding[0]} first, so links and tokens the tenant issued (undo, calendar replies, sign-in state) will not verify there.`
		: `Signing secret: written to ${secretFile}; the install uses it as long as CF_TOKEN, CF_API_KEY and INBOUND_WEBHOOK_SECRET stay unset there.`);
	return 0;
}

function usage(io: CliIo, message: string): number {
	io.err(message);
	io.err(USAGE);
	return 1;
}

/**
 * Makes the single-tenant install in DATA_DIR the tenant `id`: its files move (renames, same file system, nothing is
 * copied or rewritten) into DATA_DIR/tenants/<id>/, its mail domains are claimed, and with --import-env the per-tenant
 * variables of this environment become the tenant's settings (MCP_ENCRYPTION_KEY and BACKUP_RECOVERY_SECRET must
 * carry over, or what they encrypted cannot be read). The server must be stopped while this runs.
 */
function adopt(registry: TenantRegistry, root: string, id: string | undefined, args: string[], io: CliIo): number {
	const hosts = flagValues(args, "--host");
	if (!id || id.startsWith("--") || !hosts.length) return usage(io, "adopt needs an id and at least one --host");
	if (!existsSync(join(root, "mailflare.sqlite"))) throw new RegistryError(`${join(root, "mailflare.sqlite")} not found: nothing to adopt`);
	const dir = registry.tenantDir(id);
	if (existsSync(dir) && readdirSync(dir).length) throw new RegistryError(`${dir} already exists and is not empty`);
	if (registry.get(id)) throw new RegistryError(`Tenant "${id}" already exists`);

	// Folds the WAL into the database file, so the move is of one consistent file. A server writing at this moment
	// makes the exclusive transaction fail; one merely holding the file open is not detected: stop it first.
	const probe = new Database(join(root, "mailflare.sqlite"));
	let domains: string[];
	try {
		probe.pragma("wal_checkpoint(TRUNCATE)");
		probe.exec("BEGIN EXCLUSIVE; COMMIT;");
		domains = (probe.prepare("SELECT hostname FROM domains").all() as Array<{ hostname: string }>).map((row) => row.hostname);
	} catch (error) {
		throw new RegistryError(`Could not lock ${join(root, "mailflare.sqlite")} (stop the server first): ${error instanceof Error ? error.message : String(error)}`);
	} finally {
		probe.close();
	}

	const entries = readdirSync(root).filter((name) => !OWN_ENTRIES.has(name));
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const moved: string[] = [];
	let signingSecret: string | null = null;
	try {
		for (const name of entries) {
			renameSync(join(root, name), join(dir, name));
			moved.push(name);
		}
		// Tokens the install signed (undo, OIDC state, calendar confirmations, the forwarding-loop marker) stay valid: the
		// tenant signs with the secret the install derived, which is the first of CF_TOKEN, CF_API_KEY and
		// INBOUND_WEBHOOK_SECRET in this environment, or else the one it generated into its storage.
		signingSecret = installSigningSecret(io.env, dir);
		const secret = signingSecret;
		const transaction = registry.db.transaction(() => {
			registry.create(id, secret ? { signingSecret: secret } : undefined);
			for (const host of hosts) registry.addHost(id, host, { force: args.includes("--force") });
			for (const domain of domains) registry.claimDomain(id, domain, { source: "operator", force: args.includes("--force") });
			if (args.includes("--import-env")) {
				for (const [name, value] of Object.entries(io.env)) {
					if (value?.trim() && isTenantConfigurable(name) && envScope(name) === "tenant") registry.setConfig(id, name, value.trim());
				}
			}
		});
		transaction();
	} catch (error) {
		// Put everything back as it was.
		for (const name of moved.reverse()) renameSync(join(dir, name), join(root, name));
		throw error;
	}
	io.out(`Adopted the install in ${root} as tenant ${id}: ${moved.length} entr${moved.length === 1 ? "y" : "ies"} moved to ${dir}.`);
	io.out(signingSecret ? "Signing secret: the install's own, so links and tokens it issued stay valid." : "Signing secret: none found in this environment or the install's storage; a new one was made, so short-lived links and tokens the install issued (undo, sign-in state, confirmations) stop working.");
	io.out(`Mail domains: ${domains.join(", ") || "none"}. Hosts: ${hosts.map((host) => normalizeHostName(host)).join(", ")}.`);
	if (args.includes("--import-env")) io.out(`Settings imported: ${registry.configNames(id).join(", ") || "none"}.`);
	else io.out(`No settings imported. If the install used MCP_ENCRYPTION_KEY, BACKUP_RECOVERY_SECRET, OIDC_* or provider keys, set them with "config set" (or re-run with --import-env) before starting.`);
	return 0;
}

/** The secret a single-tenant install signs with (src/lib/security/server-secret.ts), from the variables or its storage file. */
function installSigningSecret(env: CliIo["env"], dataDir: string): string | null {
	for (const name of ["CF_TOKEN", "CF_API_KEY", "INBOUND_WEBHOOK_SECRET"]) {
		const value = env[name]?.trim();
		if (value) return value;
	}
	try {
		const stored = readFileSync(join(dataDir, "blobs", "config", "signing-secret"), "utf8").trim();
		return stored || null;
	} catch {
		return null;
	}
}

const isMain = typeof process !== "undefined" && process.argv[1] && /tenancy-cli\.(mjs|js|ts)$/.test(process.argv[1]);
if (isMain) {
	const code = runCli(process.argv.slice(2), { out: (line) => console.log(line), err: (line) => console.error(line), env: process.env });
	process.exitCode = code;
}

/**
 * Fork (docs/outbound-delivery.md): the tenant's outbound usage, read-only from its database while the server runs
 * (SQLite WAL readers do not block the writer). Counts and provider names only, never message content.
 */
function outboundReport(registry: TenantRegistry, id: string, io: CliIo): number {
	if (!registry.get(id)) throw new RegistryError(`No tenant "${id}"`);
	const file = join(registry.tenantDir(id), "mailflare.sqlite");
	if (!existsSync(file)) throw new RegistryError(`${file} not found`);
	const db = new Database(file, { readonly: true, fileMustExist: true });
	try {
		const has = (table: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
		if (!has("outbound_usage")) throw new RegistryError(`Tenant ${id} has not run the outbound migrations yet (start it once)`);
		const now = new Date().toISOString();
		const periods = [`d:${now.slice(0, 10)}`, `m:${now.slice(0, 7)}`];
		const usage = db.prepare("SELECT period, provider, messages, recipients FROM outbound_usage WHERE period IN (?, ?) ORDER BY provider, period").all(...periods);
		const quota = db.prepare("SELECT provider, daily_limit, daily_used, monthly_limit, monthly_used, exhausted_until, source, observed_at FROM outbound_quota ORDER BY provider").all();
		const alerts = db.prepare("SELECT id, threshold, created_at FROM outbound_alerts WHERE acknowledged_at IS NULL ORDER BY created_at DESC LIMIT 50").all();
		const queue = db.prepare("SELECT state, count(*) AS n FROM outbound_delivery WHERE state IN ('retrying', 'sending', 'unconfirmed') GROUP BY state").all();
		io.out(JSON.stringify({ tenant: id, usage, quota, alerts, queue }, null, 2));
		return 0;
	} finally {
		db.close();
	}
}
