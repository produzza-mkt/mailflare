import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Multi-tenancy (docs/multi-tenancy.md, "What a tenant admin cannot do"): a tenant's primary admin is an admin of one
// install, not of the server. Every admin route is classified in server/tenancy/admin-routes.tsv; a route that acts on
// the whole process must refuse in tenancy mode. A new upstream admin route fails this test until it is classified.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const api = join(root, "src", "app", "api");
/** Directories whose routes are admin routes whatever they call. */
const ADMIN_DIRS = /^(admin|backups|licenses|internal|queues|seed)(\/|$)/;
/** The admin checks of the app: a route whose own files call one is an admin route. */
const ADMIN_CALL = /\b(isPrimaryAdmin|assertPrimaryAdmin|assertAdmin|requireTeamAdmin|requireTeamSharingAdmin|authorizeDomainAdmin|authorizeBackupAdmin|requireLicenseAdmin|authorizeAdminRequest|authenticateAdminApiKey|canManageAdminAccounts|canManageDomains)\s*\(/;
const CLASSES = new Set(["tenant", "process", "platform"]);

function adminRoutes() {
	const found = new Map();
	(function walk(dir) {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.name === "route.ts") {
				const rel = relative(api, dir).split(sep).join("/");
				const files = readdirSync(dir).filter((name) => /\.tsx?$/.test(name) && !name.endsWith(".d.ts"));
				const sources = files.map((name) => readFileSync(join(dir, name), "utf8")).join("\n");
				if (ADMIN_DIRS.test(rel) || ADMIN_CALL.test(sources)) found.set(`/api/${rel}`, dir);
			}
		}
	})(api);
	return found;
}

function classified() {
	const rows = new Map();
	for (const line of readFileSync(join(root, "server", "tenancy", "admin-routes.tsv"), "utf8").split(/\r?\n/)) {
		if (!line.trim() || line.startsWith("#")) continue;
		const [route, kind, reason] = line.split("\t");
		rows.set(route, { kind, reason });
	}
	return rows;
}

test("every admin route is classified as tenant, process or platform, with a reason, and no entry is stale", () => {
	const routes = adminRoutes();
	const rows = classified();
	assert.ok(routes.size > 50, `only ${routes.size} admin routes found: the scan is broken`);
	const missing = [...routes.keys()].filter((route) => !rows.has(route));
	assert.deepEqual(missing, [], "admin routes not in server/tenancy/admin-routes.tsv: classify them (docs/multi-tenancy.md)");
	const stale = [...rows.keys()].filter((route) => !routes.has(route));
	assert.deepEqual(stale, [], "entries of server/tenancy/admin-routes.tsv that are no admin route (any more)");
	for (const [route, { kind, reason }] of rows) {
		assert.ok(CLASSES.has(kind), `${route}: class "${kind}"`);
		assert.ok(reason && reason.length > 8, `${route}: give a reason`);
	}
});

test("every process-scoped route refuses in tenancy mode in each of its handlers", () => {
	const routes = adminRoutes();
	const processRoutes = [...classified()].filter(([, row]) => row.kind === "process").map(([route]) => route);
	assert.ok(processRoutes.includes("/api/admin/update"));
	for (const route of processRoutes) {
		const dir = routes.get(route);
		// route.ts holds the handlers or re-exports each from its own file ("./GET").
		const source = readFileSync(join(dir, "route.ts"), "utf8");
		const files = [...source.matchAll(/export\s*\{[^}]*\}\s*from\s*["']([^"']+)["']/g)].map(([, from]) => {
			assert.match(from, /^\.\/[A-Z]+$/, `${route}: re-exports a handler from ${from}, which this test does not read`);
			return readFileSync(join(dir, `${from}.ts`), "utf8");
		});
		const handlers = [...[source, ...files].join("\n").matchAll(/export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b[^{]*\{\s*([^\n]*)/g)];
		assert.ok(handlers.length > 0 && handlers.length >= files.length, `${route}: no handlers found`);
		for (const [, method, first] of handlers) assert.match(first, /refuseInTenancy\(\)/, `${route} ${method} does not call refuseInTenancy() first`);
	}
});
