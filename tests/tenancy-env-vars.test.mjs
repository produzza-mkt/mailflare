import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Every environment variable the app reads must be classified for multi-tenancy (process, tenant or inherit) in
// server/tenancy/env-vars.ts, and every classified name must appear in the operator table of docs/multi-tenancy.md.
// An upstream sync that reads a new variable fails here until someone decides whether it may differ per tenant.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-tenancy-env-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	entryPoints: [join(root, "server/tenancy/env-vars.ts")],
	outfile: join(directory, "env-vars.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	logLevel: "silent",
});
const { ENV_VARS } = await import(pathToFileURL(join(directory, "env-vars.mjs")).href);

/** The app, and the plugins when they are here (packages/ is filled by the plugin sync, not by git). */
const packages = join(root, "packages");
const SOURCES = ["src", "server", ...(existsSync(packages) ? readdirSync(packages).map((name) => `packages/${name}/src`).filter((dir) => existsSync(join(root, dir))) : [])];

function* sourceFiles(dir) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!["node_modules", ".next", "dist"].includes(entry.name)) yield* sourceFiles(path);
		} else if (/\.(ts|tsx|mjs|js)$/.test(entry.name)) yield path;
	}
}

/** Name -> first file that reads it. */
function readVariables() {
	const found = new Map();
	const add = (name, path) => { if (!found.has(name)) found.set(name, relative(root, path).replaceAll("\\", "/")); };
	for (const dir of SOURCES) {
		for (const path of sourceFiles(join(root, dir))) {
			const text = readFileSync(path, "utf8");
			for (const match of text.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]+)|\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\])/g)) add(match[1] ?? match[2], path);
			for (const match of text.matchAll(/\bsource\.([A-Z][A-Z0-9_]+)/g)) add(match[1], path);
			// A plugin and a mail connector declare the variables they read: `env: ["NAME", ...]`.
			for (const list of text.matchAll(/\benv:\s*\[([^\]]*)\]/g)) for (const match of list[1].matchAll(/["']([A-Z][A-Z0-9_]+)["']/g)) add(match[1], path);
		}
	}
	// The Node runtime reads its variables through small helpers taking the name as a string.
	for (const file of ["server/runtime/env.ts", "server/runtime/mailer.ts"]) {
		const text = readFileSync(join(root, file), "utf8");
		for (const match of text.matchAll(/\b(?:optional|required|read|flag|integer|number|bool|boolean|env)\w*\(\s*["']([A-Z][A-Z0-9_]+)["']/g)) add(match[1], join(root, file));
	}
	for (const line of readFileSync(join(root, ".env.docker.example"), "utf8").split(/\r?\n/)) {
		const match = /^#?\s*([A-Z][A-Z0-9_]+)=/.exec(line);
		if (match) add(match[1], join(root, ".env.docker.example"));
	}
	return found;
}

test("every variable the app reads is classified for multi-tenancy", () => {
	const read = readVariables();
	for (const name of ["DATA_DIR", "APP_URL", "OIDC_CLIENT_SECRET", "SMTP_URL", "IMAP_PORT", "MAILFLARE_TENANCY"]) assert.ok(read.has(name), `the scan should find ${name}`);
	const unclassified = [...read].filter(([name]) => !(name in ENV_VARS)).map(([name, file]) => `${name} (${file})`);
	assert.deepEqual(unclassified, [], "classify these in server/tenancy/env-vars.ts and the table in docs/multi-tenancy.md");
});

test("the operator table in docs/multi-tenancy.md lists every classified variable with its class", () => {
	const docs = readFileSync(join(root, "docs/multi-tenancy.md"), "utf8");
	const rows = new Map();
	for (const match of docs.matchAll(/^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|\s*(process|tenant|inherit)\s*\|/gm)) rows.set(match[1], match[2]);
	const wrong = Object.entries(ENV_VARS).filter(([name, scope]) => rows.get(name) !== scope).map(([name, scope]) => `${name}: code says ${scope}, docs say ${rows.get(name) ?? "nothing"}`);
	assert.deepEqual(wrong, []);
	const stale = [...rows.keys()].filter((name) => !(name in ENV_VARS));
	assert.deepEqual(stale, [], "the docs table lists variables the code does not classify");
});

test("no code outside the runtime bootstrap reads a per-tenant variable straight from process.env", () => {
	// In tenancy mode process.env holds the operator's values, shared by every tenant; per-tenant names must be read
	// from the tenant's env object (getEnv()), which the runtime builds from the tenant's own settings. Plugins are not
	// checked: some fall back to process.env, where the server leaves none of these names (dropTenantVariables).
	const allowed = new Set([
		"server/runtime/env.ts", // builds each runtime's env from the source it is given (process.env only when tenancy is off)
		"server/runtime/mailer.ts", // same: mailerConfigFromEnv(source)
	]);
	const offenders = [];
	for (const dir of ["src", "server"]) {
		for (const path of sourceFiles(join(root, dir))) {
			const file = relative(root, path).replaceAll("\\", "/");
			if (allowed.has(file) || file.startsWith("server/tenancy/")) continue;
			const text = readFileSync(path, "utf8");
			for (const match of text.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]+)|\[\s*["']([A-Z][A-Z0-9_]+)["']\s*\])/g)) {
				const name = match[1] ?? match[2];
				if (ENV_VARS[name] === "tenant" || ENV_VARS[name] === "inherit") offenders.push(`${name} (${file})`);
			}
		}
	}
	assert.deepEqual(offenders, []);
});
