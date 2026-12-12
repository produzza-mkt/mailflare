import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Fork rc2, lot P2: shared set-up of the rc2-outbound-*.test.mjs files. A real sendEmail against a migrated
// in-memory database, with the Cloudflare send binding replaced by a recorder. Not a test file itself.

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const seconds = (ms = Date.now()) => Math.floor(ms / 1000);

export async function loadModules(tag, entryPoints) {
	const outDir = mkdtempSync(join(root, "tests", `.tmp-rc2-outbound-${tag}-`));
	after(() => rmSync(outDir, { recursive: true, force: true }));
	await build({
		entryPoints: {
			...Object.fromEntries(Object.entries(entryPoints).map(([name, path]) => [name, join(root, path)])),
			database: join(root, "server/runtime/sqlite-database.ts"),
			migrate: join(root, "server/runtime/migrate.ts"),
		},
		outdir: outDir,
		outExtension: { ".js": ".mjs" },
		bundle: true,
		splitting: true,
		platform: "node",
		format: "esm",
		target: "node22",
		tsconfig: join(root, "tsconfig.json"),
		external: ["better-sqlite3", "drizzle-orm", "drizzle-orm/*"],
		logLevel: "silent",
	});
	const load = (name) => import(pathToFileURL(join(outDir, `${name}.mjs`)).href);
	const modules = { database: await load("database"), migrate: await load("migrate") };
	for (const name of Object.keys(entryPoints)) modules[name] = await load(name);
	return modules;
}

// Nothing leaves the process (the send path also looks up recipient avatars).
export function blockNetwork() {
	const realFetch = globalThis.fetch;
	globalThis.fetch = () => Promise.resolve(new Response("{}", { status: 404 }));
	const warn = console.warn;
	console.warn = () => {};
	after(() => { globalThis.fetch = realFetch; console.warn = warn; });
}

export async function createFixture(t, modules, { email } = {}) {
	const { SqliteDatabase } = modules.database;
	const { applyMigrations } = modules.migrate;
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const raw = database.db;
	const now = seconds();
	raw.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)").run(now);
	raw.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', ?)").run(now);
	raw.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
	const sent = [];
	const env = {
		DB: database,
		BUCKET: { put: async () => undefined, get: async () => null, delete: async () => undefined, head: async () => null },
		EMAIL: email ?? { send: async (message) => { sent.push(message); return { messageId: `<cf-${sent.length}@example.com>` }; } },
		OUTBOUND_QUEUE: { send: async () => undefined },
	};
	const input = (overrides = {}) => ({ userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Quarterly report", text: "hello", ...overrides });
	return { env, raw, sent, input, database };
}
