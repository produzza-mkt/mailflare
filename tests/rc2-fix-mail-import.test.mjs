import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// rc2 F2 (second review of the import API): a filter that forwards inside raises the security version, a source key is
// looked up beyond the first ten owners, and an existing shared mailbox is recorded under the key it is looked up by.
// Same harness as rc2-import-authz.test.mjs.

const { app, newDatabase } = await loadApp("rc2-import-authz", `
	export { handleImportApiRequest } from "./src/lib/import-api/handler.ts";
	export { issueImportCredential } from "./src/lib/import-api/credentials.ts";
`, {
	mocks: {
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
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1);
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('bob', 'bob@example.com', 'hash', 'Bob', 'user', 1);
	INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES ('outsider', 'x@other.org', 'hash', 'X', 'admin', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('dom-1', 'admin', 'example.com', 'manual', 'pending', 'none', 1);
	INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('dom-2', 'outsider', 'other.org', 'manual', 'active', 'none', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-admin', 'admin', 'dom-1', 'admin', 'personal', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-bob', 'bob', 'dom-1', 'bob', 'personal', 1);
	INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-outsider', 'outsider', 'dom-2', 'x', 'personal', 1);
`;

async function world(t) {
	const base = await newDatabase(t, SEED);
	const env = { ...base.env, BUCKET: memoryBucket(), MAILFLARE_IMPORT_API: "1", OUTBOUND_QUEUE: { send: async () => {} }, INBOUND_QUEUE: { send: async () => {} } };
	return { ...base, env };
}

// `days` is the pre-rc2 input, ignored since; it only keeps these tests failing for their own reason on the old code.
const credential = (env, scopes, extra = {}) => app.issueImportCredential(env, { name: "test", scopes, hours: 24, days: 1, createdByUserId: "admin", ...extra });

function call(env, secret, method, path, { query, json, body, contentType, headers: extraHeaders } = {}) {
	const url = new URL(`https://mail.example.com/api/migration/v1/${path}`);
	for (const [k, v] of Object.entries(query ?? {})) url.searchParams.set(k, String(v));
	const headers = { ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...(extraHeaders ?? {}) };
	let payload;
	if (json !== undefined) {
		payload = JSON.stringify(json);
		headers["Content-Type"] = "application/json";
	} else if (body !== undefined) {
		payload = body;
		headers["Content-Type"] = contentType ?? "application/octet-stream";
	}
	return app.handleImportApiRequest(env, new Request(url, { method, headers, body: payload }), path.split("/"));
}

test("F2: a filter that forwards to an internal address raises the security version of the account, like the forwarding call", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret } = await credential(env, ["settings"]);
	const version = () => sqlite.prepare("select security_version v from users where id = 'bob'").get().v;
	const before = version();
	const res = await call(env, secret, "POST", "filters", { json: { mailboxId: "mb-bob", sourceKey: "gmail:bob:filter:f2", matchField: "email", matchOperator: "contains", matchValue: "boss", destination: "forward", forwardTo: "admin@example.com" } });
	assert.equal(res.status, 201, await res.clone().text());
	assert.equal(version(), before + 1);
	// A filter that does not forward leaves it alone.
	const plain = await call(env, secret, "POST", "filters", { json: { mailboxId: "mb-bob", sourceKey: "gmail:bob:filter:f2b", matchField: "email", matchOperator: "contains", matchValue: "news", destination: "spam" } });
	assert.equal(plain.status, 201, await plain.clone().text());
	assert.equal(version(), before + 1);
});

test("F2: a message delta finds its message when more than ten accounts used the same source key", async (t) => {
	const { env, sqlite } = await world(t);
	const insert = sqlite.prepare("insert into import_items (source_key, kind, target_id, user_id, bytes, credential_id, created_at, updated_at) values ('gmail:shared', 'message', ?, ?, 0, 'c', 1, 1)");
	for (let i = 0; i < 12; i += 1) insert.run(`gone-${i}`, `aghost-${String(i).padStart(2, "0")}`);
	const { secret } = await credential(env, ["mail"]);
	const raw = "From: a@sender.test\r\nTo: bob@example.com\r\nSubject: s\r\nMessage-ID: <f2@sender.test>\r\nDate: Tue, 01 Mar 2022 10:00:00 +0000\r\n\r\nBody\r\n";
	const created = await call(env, secret, "POST", "messages", { query: { mailboxId: "mb-bob", sourceKey: "gmail:shared" }, body: raw, contentType: "message/rfc822" });
	assert.equal(created.status, 201, await created.clone().text());
	const { messageId } = await created.json();
	const res = await call(env, secret, "POST", "messages/state", { json: { sourceKey: "gmail:shared", read: true } });
	assert.equal(res.status, 200, await res.clone().text());
	assert.equal((await res.json()).messageId, messageId);
});

test("F2: an existing shared mailbox is recorded under the account the key is looked up by", async (t) => {
	const { env, sqlite } = await world(t);
	sqlite.exec("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb-team', 'bob', 'dom-1', 'team', 'shared', 1)");
	const { secret } = await credential(env, ["accounts"]);
	const first = await call(env, secret, "POST", "shared-mailboxes", { json: { address: "team@example.com", sourceKey: "google:group:team" } });
	assert.equal(first.status, 200, await first.clone().text());
	assert.deepEqual(sqlite.prepare("select user_id from import_items where kind = 'shared_mailbox' and source_key = 'google:group:team'").all().map((r) => r.user_id), ["admin"]);
});
