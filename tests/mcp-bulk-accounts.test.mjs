import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const stubRoutes = ["domains/route", "domains/[id]/route", "domains/[id]/deletion/route", "domains/[id]/dns/route", "domains/[id]/dns/setup/route", "accounts/route", "accounts/[id]/route", "mailboxes/route", "mailboxes/[id]/route", "storage/route", "backups/route", "backups/restore/route", "plugins/route"];
const mocks = {
	"@modelcontextprotocol/server": `export class McpServer {}`,
	"@/lib/cloudflare": `export const getEnv = () => globalThis.__testEnv;`,
	// Creates the account row only: the real function reaches Cloudflare and mail.
	"@/app/api/accounts/create": `
		import { getDb } from "@/db";
		import { users } from "@/db/schema";
		export async function createAccountResponse(env, actor, input) {
			const email = input.username + "@example.com";
			await getDb(env).insert(users).values({ id: "new-" + input.username, email, passwordHash: "h", name: input.name ?? input.username, role: input.role });
			return Response.json({ account: { id: "new-" + input.username }, setup: { emailed: !!input.sendSetupEmail } }, { status: 201 });
		}`,
	"@/app/api/accounts/utils": `export const domainOwnerIdsForAdmin = () => ["root"];`,
	"@/lib/accounts/setup-mail": `export const sendAccountSetupMail = async () => true;`,
	...Object.fromEntries(stubRoutes.map((route) => [`@/app/api/v1/${route}`, `export const GET = 0, POST = 0, PATCH = 0, DELETE = 0;`])),
};
const { app, newDatabase } = await loadApp("mcp-bulk-accounts", `
	export { registerAdminMcpTools } from "./src/lib/mcp/admin-tools.ts";
	export { BULK_ACCOUNT_LIMIT } from "./src/lib/accounts/bulk-admin.ts";
`, { mocks });

const seed = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, can_manage_users, created_at) VALUES
		('root', 'root@example.com', 'h', 'Root', 'admin', 1, 1, 1),
		('adm2', 'adm2@example.com', 'h', 'Admin Two', 'admin', 0, 1, 1),
		('adm3', 'adm3@example.com', 'h', 'Admin Three', 'admin', 0, 0, 1),
		('u1', 'u1@example.com', 'h', 'U1', 'user', 0, 0, 1),
		('u2', 'u2@example.com', 'h', 'U2', 'user', 0, 0, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('d1', 'root', 'example.com', 'z', 'active', 1);
	INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'inst', 'team', 'active', 1);
`;
const principals = {
	root: { id: "root", email: "root@example.com", role: "admin", isPrimaryAdmin: true, canManageUsers: true },
	adm2: { id: "adm2", email: "adm2@example.com", role: "admin", isPrimaryAdmin: false, canManageUsers: true },
	adm3: { id: "adm3", email: "adm3@example.com", role: "admin", isPrimaryAdmin: false, canManageUsers: false },
};

async function tools(t, who, scopes = ["accounts"], seedSql = seed) {
	const { env, sqlite } = await newDatabase(t, seedSql);
	globalThis.__testEnv = env;
	const registered = new Map();
	app.registerAdminMcpTools({ registerTool: (name, _config, handler) => registered.set(name, handler) }, { keyId: "k", user: principals[who], scopes, mailboxIds: [], canApproveOwnSends: false }, "http://localhost", "Bearer x");
	const call = async (name, input) => { const out = await registered.get(name)(input); return { data: JSON.parse(out.content[0].text), isError: !!out.isError }; };
	return { call, registered, sqlite };
}

test("mixed batch: created, duplicate, existing, invalid and wrong-domain rows all get their own result", async (t) => {
	const { call, sqlite } = await tools(t, "root");
	const { data, isError } = await call("bulk_create_accounts", { accounts: [
		{ name: "Ann", username: "ann", domain: "example.com", personalEmail: "ann@gmail.com", sendSetupEmail: true },
		{ email: "ann@example.com", personalEmail: "ann@gmail.com" },
		{ email: "u1@example.com", personalEmail: "u1@gmail.com" },
		{ email: "bob@example.com", personalEmail: "not-an-email" },
		{ email: "cy@elsewhere.org", personalEmail: "cy@gmail.com" },
		{ email: "dee@example.com", personalEmail: "dee@gmail.com", password: "short" },
		{ email: "eli@example.com", personalEmail: "eli@gmail.com" },
	] });
	assert.equal(isError, false, JSON.stringify(data));
	const status = data.results.map((result) => result.status);
	assert.deepEqual(status, ["created", "skipped", "skipped", "failed", "failed", "failed", "created"]);
	assert.equal(data.results[1].reason, "Listed twice");
	assert.equal(data.results[2].reason, "Already registered");
	assert.equal(data.results[4].reason, "The domain is not one you manage");
	assert.equal(data.created, 2);
	assert.equal(data.results[0].emailed, true);
	assert.ok(sqlite.prepare("SELECT 1 FROM users WHERE email = 'eli@example.com'").get());
	assert.equal(sqlite.prepare("SELECT 1 FROM users WHERE email = 'cy@elsewhere.org'").get(), undefined);
});

test("more than the row cap is refused", async (t) => {
	const { call, registered } = await tools(t, "root");
	assert.equal(app.BULK_ACCOUNT_LIMIT, 50);
	assert.ok(registered.has("bulk_create_accounts"));
	const rows = Array.from({ length: 51 }, (_, index) => ({ email: `p${index}@example.com`, personalEmail: "p@gmail.com" }));
	const { data, isError } = await call("bulk_create_accounts", { accounts: rows }).catch((error) => ({ data: { error: String(error) }, isError: true }));
	assert.equal(isError, true);
	assert.ok(data.error);
});

test("a non-primary admin cannot create admin accounts", async (t) => {
	const { call } = await tools(t, "adm2");
	const { data } = await call("bulk_create_accounts", { accounts: [{ email: "boss@example.com", personalEmail: "b@gmail.com", role: "admin" }, { email: "fine@example.com", personalEmail: "f@gmail.com" }] });
	assert.equal(data.results[0].status, "failed");
	assert.equal(data.results[1].status, "created");
});

test("disable refuses primary admin, self, other admins (non-primary caller), and handles ids, emails and unknowns", async (t) => {
	const { call, sqlite } = await tools(t, "adm2");
	const { data } = await call("bulk_disable_accounts", { accounts: ["root@example.com", "adm2@example.com", "adm3@example.com", "u1@example.com", "u2", "nobody@example.com", "u1@example.com"] });
	assert.deepEqual(data.results.map((result) => result.status), ["skipped", "skipped", "skipped", "disabled", "disabled", "skipped", "skipped"]);
	assert.equal(data.results[0].reason, "The primary admin cannot be disabled");
	assert.equal(data.results[1].reason, "This is you");
	assert.equal(data.results[2].reason, "Only the primary admin can manage admin accounts");
	assert.equal(data.disabled, 2);
	const disabled = sqlite.prepare("SELECT id FROM users WHERE disabled ORDER BY id").all().map((row) => row.id);
	assert.deepEqual(disabled, ["u1", "u2"]);
});

test("the primary admin may disable another admin but not themself", async (t) => {
	const { call, sqlite } = await tools(t, "root");
	const { data } = await call("bulk_disable_accounts", { accounts: ["adm3@example.com", "root@example.com"] });
	assert.deepEqual(data.results.map((result) => result.status), ["disabled", "skipped"]);
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'root'").get().disabled, 0);
});

test("without the accounts scope the tools are not offered", async (t) => {
	const { registered } = await tools(t, "root", ["domains"]);
	assert.equal(registered.has("bulk_create_accounts"), false);
	assert.equal(registered.has("bulk_disable_accounts"), false);
});

test("an admin without user-management rights is denied", async (t) => {
	const { call, sqlite } = await tools(t, "adm3");
	for (const [name, input] of [["bulk_create_accounts", { accounts: [{ email: "z@example.com", personalEmail: "z@gmail.com" }] }], ["bulk_disable_accounts", { accounts: ["u1@example.com"] }]]) {
		const { data, isError } = await call(name, input);
		assert.equal(isError, true);
		assert.match(data.error, /Permission denied/);
	}
	assert.equal(sqlite.prepare("SELECT disabled FROM users WHERE id = 'u1'").get().disabled, 0);
});

test("a free installation (no Pro or Team license) is denied", async (t) => {
	const { call } = await tools(t, "root", ["accounts"], seed.replace(/INSERT INTO license_settings.*\n/, ""));
	const { data, isError } = await call("bulk_disable_accounts", { accounts: ["u1@example.com"] });
	assert.equal(isError, true);
	assert.match(data.error, /Permission denied/);
});
