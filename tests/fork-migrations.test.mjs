import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// The fork migration lane (docs/fork-migrations.md): migrations that exist only in this fork are numbered 9000-9999,
// carry the same file name in all three dialects, stay out of the drizzle journals, and only touch tables they create
// themselves. Every runner decides "applied" by file name, so these properties are what keep a database consistent
// when upstream adds migrations after ours were applied.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const FORK = /^9\d{3}_[a-z0-9_]+\.sql$/;
const DIALECTS = { sqlite: "drizzle/migrations", postgres: "drizzle/migrations-pg", mysql: "drizzle/migrations-mysql" };
const BUNDLES = { sqlite: "bundle.json", postgres: "bundle-postgres.json", mysql: "bundle-mysql.json" };

const outDir = mkdtempSync(join(root, "node_modules", "mailflare-fork-migrations-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getDatabaseConfig } from "./src/db/with-database.ts";
			export { openExternalDatabase } from "./src/db/external.ts";
			export { applyPendingMigrations } from "./src/lib/migrations/service.ts";
		`,
		resolveDir: root,
		sourcefile: "fork-migrations-entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, getDatabaseConfig, openExternalDatabase, applyPendingMigrations } = await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const sqlFiles = (directory) => readdirSync(join(root, directory)).filter((name) => name.endsWith(".sql")).sort();
const forkFiles = (directory) => sqlFiles(directory).filter((name) => /^9\d{3}_/.test(name));
const sqliteDir = join(root, DIALECTS.sqlite);

/** A copy of the SQLite migrations, minus `drop` and plus `extra` (name -> SQL), with the journal kept as it is. */
function stage({ drop = () => false, extra = {} } = {}) {
	const staged = mkdtempSync(join(outDir, "stage-"));
	mkdirSync(join(staged, "meta"));
	cpSync(join(sqliteDir, "meta", "_journal.json"), join(staged, "meta", "_journal.json"));
	for (const name of sqlFiles(DIALECTS.sqlite)) if (!drop(name)) cpSync(join(sqliteDir, name), join(staged, name));
	for (const [name, sql] of Object.entries(extra)) writeFileSync(join(staged, name), sql);
	return staged;
}

/** The schema as SQLite stores it, without the ledger, for comparing two databases. */
const schemaOf = (database) =>
	database.db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY type, name").all().map((row) => ({ ...row }));
const ledger = (database) => database.db.prepare("SELECT name FROM d1_migrations ORDER BY id").all().map((row) => row.name);
const open = (t) => {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	return database;
};

test("fork migrations have the same names in every dialect and nothing upstream uses the range", () => {
	const names = forkFiles(DIALECTS.sqlite);
	assert.ok(names.length > 0);
	for (const directory of Object.values(DIALECTS)) {
		assert.deepEqual(forkFiles(directory), names, directory);
		for (const name of forkFiles(directory)) assert.match(name, FORK, `${directory}/${name}`);
	}
});

test("fork migrations stay out of the drizzle journals", () => {
	for (const directory of Object.values(DIALECTS)) {
		const journal = JSON.parse(readFileSync(join(root, directory, "meta", "_journal.json"), "utf8"));
		assert.deepEqual(journal.entries.filter((entry) => /^9\d{3}_/.test(entry.tag)).map((entry) => entry.tag), [], directory);
	}
});

test("fork migrations come last in every bundle, so a fresh install runs them after upstream's", () => {
	for (const [dialect, file] of Object.entries(BUNDLES)) {
		const names = JSON.parse(readFileSync(join(root, "src/lib/migrations", file), "utf8")).migrations.map((migration) => migration.name);
		const first = names.findIndex((name) => /^9\d{3}_/.test(name));
		assert.ok(first > 0, dialect);
		assert.ok(names.slice(first).every((name) => /^9\d{3}_/.test(name)), dialect);
	}
});

test("fork migrations change only tables that fork migrations create", () => {
	// An upstream migration written later cannot know our columns, indexes or triggers. Keeping fork DDL and writes on
	// fork-owned tables means no upstream table rebuild or rename can drop them. Reading upstream tables is fine.
	for (const directory of Object.values(DIALECTS)) {
		const files = forkFiles(directory).map((name) => readFileSync(join(root, directory, name), "utf8").replace(/^\s*--.*$/gm, ""));
		const owned = new Set(files.flatMap((sql) => [...sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?[`"]?(\w+)/gi)].map((match) => match[1])));
		for (const sql of files) {
			const targets = [
				...sql.matchAll(/ALTER TABLE [`"]?(\w+)/gi),
				...sql.matchAll(/DROP (?:TABLE|INDEX)[^;]*?\bON [`"]?(\w+)/gi),
				...sql.matchAll(/DROP TABLE (?:IF EXISTS )?[`"]?(\w+)/gi),
				...sql.matchAll(/CREATE (?:UNIQUE )?INDEX [^;]*?\bON [`"]?(\w+)/gi),
				...sql.matchAll(/CREATE TRIGGER [^;]*?\bON [`"]?(\w+)/gi),
				...sql.matchAll(/^\s*UPDATE [`"]?(\w+)/gim),
				...sql.matchAll(/INSERT (?:OR \w+ )?INTO [`"]?(\w+)/gi),
				...sql.matchAll(/DELETE FROM [`"]?(\w+)/gi),
			].map((match) => match[1]);
			for (const table of targets) assert.ok(owned.has(table), `${directory}: a fork migration changes upstream table ${table}; see docs/fork-migrations.md`);
		}
	}
});

test("fresh install: every migration is recorded and the fork ones run last", async (t) => {
	const database = open(t);
	const ran = await applyMigrations(database, sqliteDir);
	assert.deepEqual([...ran].sort(), sqlFiles(DIALECTS.sqlite));
	const forks = forkFiles(DIALECTS.sqlite);
	assert.deepEqual(ran.slice(-forks.length), forks);
	assert.deepEqual(await applyMigrations(database, sqliteDir), []);
});

test("upgrade from a database at upstream main applies only the fork migrations and keeps the data", async (t) => {
	const database = open(t);
	await applyMigrations(database, stage({ drop: (name) => /^9\d{3}_/.test(name) }));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('u1', 'u1@example.test', 'x', 'U', 'user', 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, created_at) VALUES ('d1', 'u1', 'example.test', 'z', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('m1', 'u1', 'd1', 'me', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, subject, created_at) VALUES ('msg1', 'u1', 'm1', 'inbound', 'a@b.test', 'me@example.test', 'received', 's', 10);
	`);
	assert.deepEqual(await applyMigrations(database, sqliteDir), forkFiles(DIALECTS.sqlite));
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM messages").get().n, 1);
	// The fork tables work against the upgraded rows.
	database.db.prepare("INSERT INTO imap_message_flags (message_id, answered) VALUES ('msg1', 1)").run();
	database.db.prepare("DELETE FROM messages WHERE id = 'msg1'").run();
	assert.equal(database.db.prepare("SELECT count(*) AS n FROM imap_message_flags").get().n, 0, "flags cascade with their message");
});

test("an upstream migration added after ours were applied still applies, and both orders end in the same schema", async (t) => {
	// What a later upstream sync looks like: a new 01xx migration that alters upstream tables. A database that applied
	// our migrations first must end up like a fresh install, which runs the upstream one first.
	const later = {
		"0999_upstream_later.sql": [
			"ALTER TABLE `messages` ADD `later_column` text;",
			"--> statement-breakpoint",
			"CREATE INDEX `messages_later_idx` ON `messages` (`later_column`);",
			"--> statement-breakpoint",
			"CREATE TABLE `later_table` (`id` text PRIMARY KEY NOT NULL, `mailbox_id` text NOT NULL REFERENCES `mailboxes`(`id`) ON DELETE cascade);",
		].join("\n"),
	};
	const upgraded = open(t);
	await applyMigrations(upgraded, sqliteDir);
	assert.deepEqual(await applyMigrations(upgraded, stage({ extra: later })), ["0999_upstream_later.sql"]);

	const fresh = open(t);
	const ran = await applyMigrations(fresh, stage({ extra: later }));
	assert.ok(ran.indexOf("0999_upstream_later.sql") < ran.indexOf(forkFiles(DIALECTS.sqlite)[0]));

	assert.deepEqual(schemaOf(upgraded), schemaOf(fresh));
	assert.deepEqual([...ledger(upgraded)].sort(), [...ledger(fresh)].sort());
});

test("renaming an applied fork migration would re-run it, which is why fork names never change", async (t) => {
	const database = open(t);
	await applyMigrations(database, sqliteDir);
	const [first] = forkFiles(DIALECTS.sqlite);
	const renamed = stage({ drop: (name) => name === first, extra: { [first.replace(/^9\d{3}/, "9999")]: readFileSync(join(sqliteDir, first), "utf8") } });
	await assert.rejects(applyMigrations(database, renamed), /already exists/);
});

test("the bundle runner (PostgreSQL) installs the fork migrations last and records the same names", async () => {
	const database = openExternalDatabase(getDatabaseConfig({ DATABASE_URL: "pglite://memory" }), true);
	const result = await applyPendingMigrations(database);
	assert.equal(result.ready, true);
	const forks = forkFiles(DIALECTS.postgres);
	assert.deepEqual(result.applied.slice(-forks.length), forks);
	for (const table of ["imap_uids", "imap_message_flags", "imap_folder_state"]) {
		const found = await database.prepare("SELECT table_name AS name FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = ?").bind(table).first();
		assert.ok(found, table);
	}
});
