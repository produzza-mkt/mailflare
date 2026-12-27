import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createdTableName } from "../src/lib/plugins/migration-sql.mjs";

export const MIGRATION_FOLDERS = { sqlite: "sqlite", postgres: "pg", mysql: "mysql" };
const BREAKPOINT = "--> statement-breakpoint";

/** Numbered migrations shipped in a plugin package. */
export function readMigrationFiles(plugin) {
	return Object.fromEntries(Object.entries(MIGRATION_FOLDERS).map(([dialect, folder]) => {
		const directory = join(plugin.directory, "migrations", folder);
		const files = existsSync(directory) ? readdirSync(directory).filter((name) => name.endsWith(".sql")).sort() : [];
		return [dialect, files.map((file) => ({
			name: file.replace(/\.sql$/, ""),
			...(/_baseline\.sql$/.test(file) ? { baseline: true } : {}),
			statements: readFileSync(join(directory, file), "utf8").split(BREAKPOINT).map((part) => part.trim()).filter(Boolean),
		}))];
	}));
}

/** Permanent tables explicitly created by these migrations. Identifiers are local to Mailflare's database schema. */
export function createdMigrationTables(migrations) {
	const tables = new Set();
	for (const { statements } of migrations) {
		for (const statement of statements) {
			const table = createdTableName(statement);
			if (table) tables.add(table);
		}
	}
	return tables;
}

export function checkMigrationFiles(plugin, files, coreTables) {
	if (!plugin.tables?.length) {
		if (Object.values(files).some((list) => list.length)) throw new Error(`Plugin ${plugin.id} has migration files but lists no tables`);
		return;
	}
	const names = Object.fromEntries(Object.entries(files).map(([dialect, list]) => [dialect, list.map((file) => file.name).join(",")]));
	if (new Set(Object.values(names)).size !== 1) throw new Error(`Plugin ${plugin.id}: the migration files differ between dialects (${JSON.stringify(names)})`);
	const numbered = createdMigrationTables(files.sqlite.filter((file) => !file.baseline));
	const inheritsBaseline = plugin.tables.some((table) => coreTables.has(table) && !numbered.has(table));
	if (inheritsBaseline && files.sqlite[0]?.name !== "0000_baseline") throw new Error(`Plugin ${plugin.id} has tables from the core history but no 0000_baseline.sql`);
}
