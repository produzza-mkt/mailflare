import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const directory = mkdtempSync(join(root, "node_modules", "mailflare-sender-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { getAuthorizedSenderAddress } from "./src/lib/email/sender.ts";
		`,
		resolveDir: root,
		sourcefile: "sender-test-entry.ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	alias: { "next/headers": "next/headers.js", "next/server": "next/server.js", "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	logLevel: "silent",
});
const { SqliteDatabase, applyMigrations, getAuthorizedSenderAddress } = await import(pathToFileURL(join(directory, "entry.mjs")).href);

async function sender(t, { main, other }) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.exec(`
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('ana', 'ana@main.test', 'hash', 'Ana', 'admin', 1, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, sending_provider, created_at) VALUES
			('main', 'ana', 'main.test', 'z1', 'active', '${main}', 1),
			('other', 'ana', 'other.test', 'z2', 'active', '${other}', 1);
		INSERT INTO mailboxes (id, user_id, domain_id, local_part, display_name, use_all_domains, created_at) VALUES ('box', 'ana', 'main', 'ana', 'Ana', 1, 1);
		INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, label, enabled, masked, created_at) VALUES
			('a1', 'box', 'other', 'vendas', NULL, 1, 0, 1),
			('a2', 'box', 'other', 'oculto', NULL, 1, 1, 1);
	`);
	const env = { DB: database, MAILFLARE_RUNTIME: "node" };
	return async (from) => (await getAuthorizedSenderAddress(env, { userId: "ana", mailboxId: "box", from })).fromAddr;
}

test("an address on a receive-only domain sends from the mailbox's own address", async (t) => {
	const from = await sender(t, { main: "resend", other: "none" });
	assert.match(await from("ana@other.test"), /ana@main\.test/);
	assert.match(await from("vendas@other.test"), /ana@main\.test/);
	assert.match(await from("ana@main.test"), /ana@main\.test/);
});

test("a masked alias is not swapped for the address it hides", async (t) => {
	const from = await sender(t, { main: "resend", other: "none" });
	assert.match(await from("oculto@other.test"), /oculto@other\.test/);
});

test("the address stays when its domain sends, or when the mailbox's own domain cannot", async (t) => {
	assert.match(await (await sender(t, { main: "resend", other: "ses" }))("ana@other.test"), /ana@other\.test/);
	assert.match(await (await sender(t, { main: "none", other: "none" }))("ana@other.test"), /ana@other\.test/);
});

test("an address the mailbox does not own is still refused", async (t) => {
	const from = await sender(t, { main: "resend", other: "none" });
	await assert.rejects(from("bia@other.test"), /does not match/);
});
