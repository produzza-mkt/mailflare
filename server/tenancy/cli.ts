import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { envScope, isTenantConfigurable } from "./env-vars";
import { RegistryError, SETUP_PARAM_NAME, TenantRegistry, normalizeHostName } from "./registry";

/**
 * The tenant control plane: `node dist/tenancy-cli.mjs <command>` (in the image: `docker exec <container> node
 * dist/tenancy-cli.mjs ...`). It edits `<DATA_DIR>/control.sqlite`; a running server picks host, domain and status
 * changes up at once and configuration changes when the tenant's runtime is opened again. See docs/multi-tenancy.md.
 */
const USAGE = `Usage: tenancy-cli <command>

  list                                   tenants, status, hosts and mail domains
  create <id> --host <host> [--host ...] [--domain <domain> ...] [--open-setup]
                                         new tenant; prints a one-time setup link (no link with --open-setup)
  setup-link <id> --host <host>          a new setup link, while the tenant has no admin yet
  host add|remove <id> <host>            HTTP host names that reach the tenant
  domain add|remove <id> <domain>        mail domains (IMAP/SMTP logins and inbound mail); one tenant per domain
  suspend <id> | activate <id>           suspended: HTTP 503, mail logins refused, inbound mail deferred, jobs stopped
  config list <id>                       names of the tenant's settings (values are never printed)
  config set <id> NAME=value [...]       per-tenant settings (docs/multi-tenancy.md lists which)
  config unset <id> NAME [...]
  adopt <id> --host <host> [--host ...] [--import-env]
                                         turn this DATA_DIR's single-tenant install into tenant <id> (server stopped)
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

function setupLink(host: string, token: string): string {
	return `https://${host}/?${SETUP_PARAM_NAME}=${token}`;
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
			const token = openSetup ? null : Buffer.from(randomBytes(24)).toString("base64url");
			const transaction = registry.db.transaction(() => {
				registry.create(id, { setupToken: token });
				for (const host of hosts) registry.addHost(id, host);
				for (const domain of flagValues(args, "--domain")) registry.claimDomain(id, domain);
			});
			transaction();
			mkdirSync(registry.tenantDir(id), { recursive: true });
			io.out(`Created tenant ${id}.`);
			if (token) io.out(`One-time setup link (works until the first admin exists): ${setupLink(normalizeHostName(hosts[0])!, token)}`);
			else io.out(`Setup is open: the first visitor of https://${normalizeHostName(hosts[0])}/setup becomes its admin.`);
			return 0;
		}
		case "setup-link": {
			const host = flagValues(args, "--host")[0];
			if (!id || !host) return usage(io, "setup-link needs an id and --host");
			const record = registry.get(id);
			if (!record) throw new RegistryError(`No tenant "${id}"`);
			const token = Buffer.from(randomBytes(24)).toString("base64url");
			registry.resetSetupToken(id, token);
			io.out(`One-time setup link (works until the first admin exists; the server ignores it once one does): ${setupLink(normalizeHostName(host) ?? host, token)}`);
			return 0;
		}
		case "host":
		case "domain": {
			const [action, tenantId, value] = args;
			if (!tenantId || !value || (action !== "add" && action !== "remove")) return usage(io, `${command} add|remove <id> <${command}>`);
			if (command === "host") {
				if (action === "add") io.out(`Host ${registry.addHost(tenantId, value)} now reaches tenant ${tenantId}.`);
				else io.out(registry.removeHost(tenantId, value) ? `Host removed.` : `Tenant ${tenantId} has no such host.`);
			} else {
				if (action === "add") io.out(`Mail domain ${registry.claimDomain(tenantId, value)} now belongs to tenant ${tenantId}.`);
				else io.out(registry.releaseDomain(tenantId, value) ? `Mail domain released.` : `Tenant ${tenantId} has no such domain.`);
			}
			return 0;
		}
		case "suspend":
		case "activate": {
			if (!id) return usage(io, `${command} <id>`);
			registry.setStatus(id, command === "suspend" ? "suspended" : "active");
			io.out(`Tenant ${id} is ${command === "suspend" ? "suspended" : "active"}.`);
			return 0;
		}
		case "config": {
			const [action, tenantId, ...rest] = args;
			if (!tenantId || !["list", "set", "unset"].includes(action)) return usage(io, "config list|set|unset <id> ...");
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
					mkdirSync(join(root, "deleted"), { recursive: true });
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
	mkdirSync(dir, { recursive: true });
	const moved: string[] = [];
	try {
		for (const name of entries) {
			renameSync(join(root, name), join(dir, name));
			moved.push(name);
		}
		const transaction = registry.db.transaction(() => {
			registry.create(id);
			for (const host of hosts) registry.addHost(id, host);
			for (const domain of domains) registry.claimDomain(id, domain);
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
	io.out(`Mail domains: ${domains.join(", ") || "none"}. Hosts: ${hosts.map((host) => normalizeHostName(host)).join(", ")}.`);
	if (args.includes("--import-env")) io.out(`Settings imported: ${registry.configNames(id).join(", ") || "none"}.`);
	else io.out(`No settings imported. If the install used MCP_ENCRYPTION_KEY, BACKUP_RECOVERY_SECRET, OIDC_* or provider keys, set them with "config set" (or re-run with --import-env) before starting.`);
	return 0;
}

const isMain = typeof process !== "undefined" && process.argv[1] && /tenancy-cli\.(mjs|js|ts)$/.test(process.argv[1]);
if (isMain) {
	const code = runCli(process.argv.slice(2), { out: (line) => console.log(line), err: (line) => console.error(line), env: process.env });
	process.exitCode = code;
}
