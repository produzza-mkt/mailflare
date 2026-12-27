import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { memoryBucket } from "./helpers/memory-bucket.mjs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import Database from "better-sqlite3";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = join(root, "node_modules", ".cache", "backup-restore-oidc");
const outfile = join(outDir, "backup.mjs");
await build({
	stdin: {
		contents: 'export * from "./src/lib/backups/export";',
		resolveDir: root,
		loader: "ts",
	},
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
const { exportDatabaseRecords, restoreDatabaseRecords } = await import(pathToFileURL(outfile).href);
const { migrations } = JSON.parse(readFileSync(join(root, "src/lib/migrations/bundle.json"), "utf8"));

function d1(sqlite) {
	const prepare = (sql) => {
		const statement = {
			values: [],
			bind(...values) {
				statement.values = values;
				return statement;
			},
			async all() {
				return { results: sqlite.prepare(sql).all(...statement.values), success: true, meta: {} };
			},
			async run() {
				const result = sqlite.prepare(sql).run(...statement.values);
				return { results: [], success: true, meta: { changes: result.changes } };
			},
			async first() {
				return sqlite.prepare(sql).get(...statement.values) ?? null;
			},
		};
		return statement;
	};
	return {
		prepare,
		async batch(statements) {
			return Promise.all(statements.map((statement) => statement.run()));
		},
	};
}

function database() {
	const sqlite = new Database(":memory:");
	sqlite.pragma("foreign_keys = ON");
	for (const migration of migrations) {
		for (const statement of migration.statements) sqlite.exec(statement);
	}
	return sqlite;
}

function addUser(sqlite) {
	sqlite.prepare(
		`INSERT INTO users (
			id, email, password_hash, name, role, is_primary_admin, disabled, can_manage_mailboxes,
			can_manage_domains, can_manage_users, keyboard_shortcuts_enabled, spam_protection_enabled,
			show_full_recipient_addresses, remote_content_mode, require_second_factor, totp_enabled, created_at
		) VALUES ('u1', 'u1@example.test', 'hash', 'User', 'user', 0, 0, 0, 0, 0, 1, 1, 0, 'allow', 0, 0, 1)`,
	).run();
}

const toBuffer = (bytes) => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);

test("a linked identity survives export and restore", async () => {
	const sqlite = database();
	addUser(sqlite);
	sqlite.exec("INSERT INTO user_identities VALUES ('i1', 'https://idp.test/r', 'sub-1', 'u1', 1, NULL)");
	const handle = d1(sqlite);
	const backup = await exportDatabaseRecords(handle);
	await restoreDatabaseRecords(handle, toBuffer(backup), { bucket: memoryBucket() });
	assert.deepEqual(sqlite.prepare("SELECT issuer, subject, user_id FROM user_identities").all(), [
		{ issuer: "https://idp.test/r", subject: "sub-1", user_id: "u1" },
	]);
});

test("oidc_attempts rows are never exported", async () => {
	const sqlite = database();
	addUser(sqlite);
	sqlite.exec("INSERT INTO oidc_attempts (id, state_hash, purpose, binding_hash, expires_at, created_at) VALUES ('a1', 'sh', 'login', 'bh', 9, 1)");
	const backup = await exportDatabaseRecords(d1(sqlite));
	const document = JSON.parse(new TextDecoder().decode(backup));
	assert.equal(document.tables.oidc_attempts, undefined);
	assert.ok(!JSON.stringify(document.includedTables ?? []).includes("oidc_attempts"));
	assert.ok(document.tables.user_identities !== undefined, "user_identities is exported");
});

test("a backup from before the table restores into a database that has it", async () => {
	const source = database();
	addUser(source);
	const document = JSON.parse(new TextDecoder().decode(await exportDatabaseRecords(d1(source))));
	// A document written before the table existed has neither the rows nor the table in its table list.
	delete document.tables.user_identities;
	document.includedTables = document.includedTables.filter((table) => table !== "user_identities");
	const old = new TextEncoder().encode(JSON.stringify(document));
	const target = database();
	addUser(target);
	target.exec("INSERT INTO user_identities VALUES ('i1', 'https://idp.test/r', 'sub-1', 'u1', 1, NULL)");
	await restoreDatabaseRecords(d1(target), toBuffer(old), { bucket: memoryBucket() });
	assert.equal(target.prepare("SELECT COUNT(*) AS count FROM user_identities").get().count, 0);
	assert.equal(target.prepare("SELECT COUNT(*) AS count FROM users").get().count, 1);
});
