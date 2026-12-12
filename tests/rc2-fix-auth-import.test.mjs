import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// Fork, rc2 lot F1 (devops docs/plano-seguranca-rc2.md, revisão adversarial R1), items 2 and 7:
// 2. An import credential with the `accounts` scope creates accounts and pre-binds them to provider identities (P6),
//    so issuing one needs a step-up of the primary admin (`admin.import_credential`), like the other sensitive admin
//    actions. Credentials without `accounts` are issued as before.
// 7. The import pre-binds only an account nobody has used. Besides the web sign-in (`users.last_sign_in_at`), an API
//    key, a device key or an app password that was used, or a device key at all (a mobile sign-in), count as use.
// Real migrations on in-memory SQLite, the real import handler and the real admin route; the session and the step-up
// grant are stubbed.

const ISSUER = "https://auth.example.com/application/o/mailflare/";

const { app, newDatabase } = await loadApp("rc2-fix-auth-import", `
	export { handleImportApiRequest } from "./src/lib/import-api/handler.ts";
	export { issueImportCredential } from "./src/lib/import-api/credentials.ts";
	export { POST as issueRoute } from "./src/app/api/admin/import-credentials/route.ts";
`, {
	mocks: {
		"@/lib/cloudflare": "export function getEnv(){return globalThis.f1import.env}",
		"@/lib/api/auth": "export async function requireSessionUser(){return {user: globalThis.f1import.actor, error: null}}",
		"@/lib/auth/origin": "export function hasValidSessionMutationOrigin(){return true} export function isForeignBrowserRequest(){return false} export function isSameOriginRequest(){return true}",
		"@/lib/auth/webauthn/grants": `
			export class StaleStepUpProofError extends Error {}
			export async function createStepUpGrant(){return 'grant'}
			export async function bumpSecurityVersion(){}
			export async function consumeStepUpGrant(env, input){
				const ok = input.token === 'good-grant' && input.action === 'admin.import_credential' && !input.targetUserId && input.userId === 'admin' && input.sessionToken === 'admin-session';
				globalThis.f1import.grantsSpent.push({ action: input.action, targetUserId: input.targetUserId ?? null, ok });
				return ok;
			}`,
		"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true,canShareMailboxes:true,canForwardEmail:true}}",
		"@/lib/domains/service": "export async function addDomainForUser(){throw new Error('not in these tests')}",
		"@/app/api/accounts/create": `
			import { getDb } from "@/db";
			import { users, mailboxes } from "@/db/schema";
			export async function createAccountResponse(env, actor, input){
				const db = getDb(env);
				const id = "usr_" + input.username;
				const [domain] = await env.DB.db.prepare("select hostname from domains where id = ?").all(input.domainId);
				await db.insert(users).values({ id, email: input.username + "@" + domain.hostname, passwordHash: "x", name: input.username, role: "user", createdByUserId: actor.id });
				await db.insert(mailboxes).values({ id: "mbx_" + input.username, userId: id, domainId: input.domainId, localPart: input.username, useAllDomains: input.useAllDomains });
				return Response.json({ account: { id } }, { status: 201 });
			}`,
	},
});

const SEED = `
	INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES ('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1, 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('dom-1', 'admin', 'example.com', 'manual', 'pending', 'none', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-admin', 'admin', 'dom-1', 'admin', 'personal', 1);
`;
const OIDC = { OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: "mailflare", OIDC_CLIENT_SECRET: "secret", APP_URL: "https://mail.example.com" };

async function world(t) {
	const base = await newDatabase(t, SEED);
	const env = { ...base.env, BUCKET: memoryBucket(), MAILFLARE_IMPORT_API: "1", OUTBOUND_QUEUE: { send: async () => {} }, INBOUND_QUEUE: { send: async () => {} }, ...OIDC };
	const [actor] = base.sqlite.prepare("select * from users where id = 'admin'").all();
	globalThis.f1import = { env, grantsSpent: [], actor: { id: actor.id, email: actor.email, role: "admin", isPrimaryAdmin: true, disabled: false, deletedAt: null } };
	return { ...base, env };
}

// ---- Item 2: step-up to issue an `accounts` credential ---------------------------------------------------------

const issue = (body) => app.issueRoute(new Request("https://mail.example.com/api/admin/import-credentials", {
	method: "POST",
	headers: { "Content-Type": "application/json", Authorization: "Bearer admin-session" },
	body: JSON.stringify(body),
}));
const credentialCount = (sqlite) => sqlite.prepare("select count(*) n from import_credentials").get().n;

test("F1-2: credencial com escopo accounts sem step-up é recusada e nada é emitido", async (t) => {
	const { sqlite } = await world(t);
	const response = await issue({ name: "Google migration", scopes: ["accounts", "mail"] });
	assert.equal(response.status, 401);
	assert.equal(credentialCount(sqlite), 0);
	const wrong = await issue({ name: "Google migration", scopes: ["accounts"], stepUpToken: "bad-grant-token" });
	assert.equal(wrong.status, 401);
	assert.equal(credentialCount(sqlite), 0);
});

test("F1-2: com o step-up admin.import_credential do admin primário, a credencial accounts é emitida", async (t) => {
	const { sqlite } = await world(t);
	const response = await issue({ name: "Google migration", scopes: ["accounts", "mail"], stepUpToken: "good-grant" });
	assert.equal(response.status, 201);
	assert.ok((await response.json()).secret);
	assert.equal(credentialCount(sqlite), 1);
	assert.deepEqual(globalThis.f1import.grantsSpent.filter((grant) => grant.ok), [{ action: "admin.import_credential", targetUserId: null, ok: true }]);
});

test("F1-2: pedido inválido não gasta o step-up", async (t) => {
	await world(t);
	assert.equal((await issue({ name: "", scopes: ["accounts"], stepUpToken: "good-grant" })).status, 400);
	assert.equal(globalThis.f1import.grantsSpent.length, 0);
});

test("F1-2: credencial sem escopo accounts continua sem step-up", async (t) => {
	const { sqlite } = await world(t);
	const response = await issue({ name: "Mail only", scopes: ["mail", "calendar"] });
	assert.equal(response.status, 201);
	assert.equal(credentialCount(sqlite), 1);
	assert.equal(globalThis.f1import.grantsSpent.length, 0);
});

// ---- Item 7: "nobody signed in" includes keys and app passwords ----------------------------------------------

function account(env, secret, body) {
	const url = new URL("https://mail.example.com/api/migration/v1/accounts");
	return app.handleImportApiRequest(env, new Request(url, { method: "POST", headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }), ["accounts"]);
}
const identity = (sqlite, userId) => sqlite.prepare("select subject from oidc_identities where user_id = ?").get(userId);

/** An account the import created earlier, without a binding, then used through `kind` (`lastUsed` or not). */
async function importedThenUsed(t, kind, lastUsed) {
	const { env, sqlite } = await world(t);
	const { secret } = await app.issueImportCredential(env, { name: "test", scopes: ["accounts"], hours: 24, createdByUserId: "admin" });
	const first = await account(env, secret, { email: "ana@example.com", sourceKey: "g:account:1:me" });
	assert.equal(first.status, 201);
	const { userId } = await first.json();
	if (kind) {
		sqlite.prepare("insert into api_keys (id, kind, user_id, name, prefix, key_hash, scopes, created_at, last_used_at) values (?, ?, ?, 'k', 'mf_', 'h', '[]', 1, ?)").run(`key-${kind}`, kind, userId, lastUsed ? 5 : null);
	}
	const later = await account(env, secret, { email: "ana@example.com", sourceKey: "g:account:1:me", oidcSubject: "sub-ana" });
	return { sqlite, userId, later };
}

for (const kind of ["app", "device", "legacy"]) {
	test(`F1-7: conta importada com chave '${kind}' já usada não é pré-vinculada pela importação`, async (t) => {
		const { sqlite, userId, later } = await importedThenUsed(t, kind, true);
		assert.equal(later.status, 409);
		assert.equal((await later.json()).code, "oidc_prelink_refused");
		assert.equal(identity(sqlite, userId), undefined);
	});
}

test("F1-7: uma chave de dispositivo existe só depois de um login no app: conta não é pré-vinculada", async (t) => {
	const { sqlite, userId, later } = await importedThenUsed(t, "device", false);
	assert.equal(later.status, 409);
	assert.equal(identity(sqlite, userId), undefined);
});

test("F1-7: senha de app criada e nunca usada não impede o pré-vínculo; sem uso, vincula como antes", async (t) => {
	const unused = await importedThenUsed(t, "app", false);
	assert.equal(unused.later.status, 200);
	assert.equal(identity(unused.sqlite, unused.userId)?.subject, "sub-ana");
});

test("F1-7: conta importada sem uso nenhum é pré-vinculada como antes", async (t) => {
	const { sqlite, userId, later } = await importedThenUsed(t, null, false);
	assert.equal(later.status, 200);
	assert.equal(identity(sqlite, userId)?.subject, "sub-ana");
});

for (const action of ["auth.device_login", "auth.app_password_login"]) {
	test(`F1-7: chave revogada (linha apagada) mas com '${action}' na auditoria: conta não é pré-vinculada`, async (t) => {
		const { env, sqlite } = await world(t);
		const { secret } = await app.issueImportCredential(env, { name: "test", scopes: ["accounts"], hours: 24, createdByUserId: "admin" });
		const { userId } = await (await account(env, secret, { email: "ana@example.com", sourceKey: "g:account:1:me" })).json();
		// The key was used and then revoked: the api_keys row is gone, the sign-in stays in the audit log.
		sqlite.prepare("insert into audit_logs (id, actor_user_id, target_user_id, action, created_at) values ('aud-1', ?, ?, ?, 5)").run(userId, userId, action);
		const later = await account(env, secret, { email: "ana@example.com", sourceKey: "g:account:1:me", oidcSubject: "sub-ana" });
		assert.equal(later.status, 409);
		assert.equal(identity(sqlite, userId), undefined);
	});
}
