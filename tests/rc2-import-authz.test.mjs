import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";
import { memoryBucket } from "./helpers/memory-bucket.mjs";

// rc2 (P1, A3 and B8 of docs/relatorios/seguranca-fork-mailflare.md in the devops repo): what an import credential may
// do. Forwarding stays inside the issuing admin's domains, settings writes reach the main audit log, credentials last
// hours and may be tied to client addresses, and a `sourceKey` only ever matches items of the same owner and kind.
// Same harness as import-api.test.mjs: real migrations on in-memory SQLite and the real handler.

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

const card = (uid, name) => `BEGIN:VCARD\r\nVERSION:3.0\r\nUID:${uid}\r\nFN:${name}\r\nN:${name};;;;\r\nEND:VCARD\r\n`;
const event = (uid, summary) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//t//t", "BEGIN:VEVENT", `UID:${uid}`, "DTSTAMP:20220101T000000Z", "DTSTART:20220301T100000Z", "DTEND:20220301T110000Z", `SUMMARY:${summary}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

test("A3: forwarding externo é recusado (conta e filtro), com código próprio, e nada é gravado", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret } = await credential(env, ["settings"]);
	const res = await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "spy@gmail.com" } });
	assert.equal(res.status, 422);
	assert.equal((await res.json()).code, "external_forwarding_refused");
	assert.equal(sqlite.prepare("select forwarding_email from users where id = 'bob'").get().forwarding_email, null);
	// Another admin's domain on the same install is outside too.
	const other = await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "x@other.org" } });
	assert.equal(other.status, 422);
	// A filter that forwards outside is the same hole.
	const filter = await call(env, secret, "POST", "filters", { json: { mailboxId: "mb-bob", sourceKey: "gmail:bob:filter:1", matchField: "email", matchOperator: "contains", matchValue: "bank", destination: "forward", forwardTo: "spy@gmail.com", keepCopy: true } });
	assert.equal(filter.status, 422);
	assert.equal((await filter.json()).code, "external_forwarding_refused");
	assert.equal(sqlite.prepare("select count(*) n from routing_rules").get().n, 0);
	// Turning forwarding off is always allowed.
	assert.equal((await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: null } })).status, 200);
});

test("A3: forwarding interno grava audit log e sobe a versão de segurança da conta alvo", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret, credential: cred } = await credential(env, ["settings"]);
	const before = sqlite.prepare("select security_version v from users where id = 'bob'").get().v;
	const res = await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "admin@example.com" } });
	assert.equal(res.status, 200);
	assert.equal(sqlite.prepare("select forwarding_email from users where id = 'bob'").get().forwarding_email, "admin@example.com");
	assert.equal(sqlite.prepare("select security_version v from users where id = 'bob'").get().v, before + 1);
	const row = sqlite.prepare("select actor_user_id, target_user_id, metadata from audit_logs where action = 'import.forwarding_changed'").get();
	assert.ok(row, "the change is in the main audit log");
	assert.equal(row.actor_user_id, "admin");
	assert.equal(row.target_user_id, "bob");
	assert.equal(JSON.parse(row.metadata).credentialId, cred.id);
	// The other settings writes are audited as well.
	assert.equal((await call(env, secret, "POST", "mailbox-settings", { json: { mailboxId: "mb-bob", signature: "Bob" } })).status, 200);
	assert.equal((await call(env, secret, "POST", "filters", { json: { mailboxId: "mb-bob", sourceKey: "gmail:bob:filter:2", matchField: "email", matchOperator: "contains", matchValue: "boss", destination: "forward", forwardTo: "admin@example.com" } })).status, 201);
	const actions = sqlite.prepare("select action from audit_logs where target_user_id = 'bob' order by action").all().map((r) => r.action);
	assert.deepEqual(actions, ["import.filter_created", "import.forwarding_changed", "import.mailbox_settings_changed"]);
});

test("A3: credencial vence no prazo em horas (padrão 24 h, teto 72 h)", async (t) => {
	const { env, sqlite } = await world(t);
	const span = (id) => {
		const row = sqlite.prepare("select created_at, expires_at from import_credentials where id = ?").get(id);
		return row.expires_at - row.created_at;
	};
	const two = await app.issueImportCredential(env, { name: "t", scopes: ["mail"], hours: 2, createdByUserId: "admin" });
	assert.equal(span(two.credential.id), 2 * 3600);
	const plain = await app.issueImportCredential(env, { name: "t", scopes: ["mail"], createdByUserId: "admin" });
	assert.equal(span(plain.credential.id), 24 * 3600);
	const long = await app.issueImportCredential(env, { name: "t", scopes: ["mail"], hours: 500, createdByUserId: "admin" });
	assert.equal(span(long.credential.id), 72 * 3600);
	// Past its hours it is refused.
	assert.equal((await call(env, two.secret, "GET", "whoami")).status, 200);
	sqlite.prepare("update import_credentials set created_at = created_at - 7201, expires_at = expires_at - 7201 where id = ?").run(two.credential.id);
	assert.equal((await call(env, two.secret, "GET", "whoami")).status, 401);
});

test("A3: IP fora da lista é recusado; sem lista, qualquer IP passa", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret, credential: cred } = await credential(env, ["mail"], { allowedIps: ["203.0.113.5", "2001:DB8::1"] });
	assert.deepEqual(cred.allowedIps, ["203.0.113.5", "2001:db8::1"]);
	assert.equal((await call(env, secret, "GET", "whoami", { headers: { "x-mailflare-client-ip": "203.0.113.5" } })).status, 200);
	assert.equal((await call(env, secret, "GET", "whoami", { headers: { "x-mailflare-client-ip": "2001:db8::1" } })).status, 200);
	const refused = await call(env, secret, "GET", "folders", { headers: { "x-mailflare-client-ip": "198.51.100.7" } });
	assert.equal(refused.status, 403);
	assert.equal(sqlite.prepare("select outcome from import_audit where credential_id = ? order by created_at desc").get(cred.id).outcome, "refused_403");
	// No client address at all: refused, never waved through.
	assert.equal((await call(env, secret, "GET", "whoami")).status, 403);
	// A credential without a list is not tied to an address.
	const open = await credential(env, ["mail"]);
	assert.equal((await call(env, open.secret, "GET", "whoami", { headers: { "x-mailflare-client-ip": "198.51.100.7" } })).status, 200);
	// A malformed address is refused at issue.
	await assert.rejects(credential(env, ["mail"], { allowedIps: ["not-an-ip"] }), /IP/);
});

test("B8: mesma sourceKey de outro dono não sobrescreve", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret } = await credential(env, ["contacts", "calendar"]);
	// Bob already has a contact named p1.vcf.
	assert.equal((await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "p1.vcf", sourceKey: "people:bob:own" }, body: card("bob-own", "Bob Own"), contentType: "text/vcard" })).status, 201);
	// Admin's contact under a key, then the same key aimed at Bob's p1.vcf.
	assert.equal((await call(env, secret, "PUT", "contacts", { query: { userId: "admin", name: "p1.vcf", sourceKey: "people:shared-key" }, body: card("admin-p1", "Admin P1"), contentType: "text/vcard" })).status, 201);
	const res = await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "p1.vcf", sourceKey: "people:shared-key" }, body: card("bob-own", "Overwritten"), contentType: "text/vcard" });
	assert.equal(res.status, 409, await res.clone().text());
	const bobCards = sqlite.prepare("select body from dav_cards where user_id = 'bob'").all();
	assert.equal(bobCards.length, 1);
	assert.match(bobCards[0].body, /Bob Own/);
	// Same for an event.
	assert.equal((await call(env, secret, "PUT", "calendar", { query: { userId: "bob", name: "e1.ics", sourceKey: "gcal:bob:own" }, body: event("bob-e1", "Bob Own"), contentType: "text/calendar" })).status, 201);
	assert.equal((await call(env, secret, "PUT", "calendar", { query: { userId: "admin", name: "e1.ics", sourceKey: "gcal:shared-key" }, body: event("admin-e1", "Admin"), contentType: "text/calendar" })).status, 201);
	const ev = await call(env, secret, "PUT", "calendar", { query: { userId: "bob", name: "e1.ics", sourceKey: "gcal:shared-key" }, body: event("bob-e1", "Overwritten"), contentType: "text/calendar" });
	assert.equal(ev.status, 409, await ev.clone().text());
	assert.match(sqlite.prepare("select body from dav_calendar_objects where user_id = 'bob' and name = 'e1.ics'").get().body, /Bob Own/);
	// A message under a key another account already used is that account's own new message, not the other one.
	const raw = "From: a@sender.test\r\nTo: bob@example.com\r\nSubject: s\r\nMessage-ID: <m1@sender.test>\r\nDate: Tue, 01 Mar 2022 10:00:00 +0000\r\n\r\nBody\r\n";
	const { secret: mail } = await credential(env, ["mail"]);
	const first = await (await call(env, mail, "POST", "messages", { query: { mailboxId: "mb-admin", sourceKey: "gmail:m1" }, body: raw, contentType: "message/rfc822" })).json();
	const second = await call(env, mail, "POST", "messages", { query: { mailboxId: "mb-bob", sourceKey: "gmail:m1" }, body: raw, contentType: "message/rfc822" });
	assert.equal(second.status, 201);
	assert.notEqual((await second.json()).messageId, first.messageId);
	// With the key on two accounts, a delta that names only the key is ambiguous and changes nothing.
	assert.equal((await call(env, mail, "POST", "messages/state", { json: { sourceKey: "gmail:m1", read: true } })).status, 409);
});

test("B8: mesma sourceKey com outro nome não sobrescreve um recurso do próprio usuário", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret } = await credential(env, ["contacts"]);
	assert.equal((await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "a.vcf", sourceKey: "people:bob:a" }, body: card("a", "Imported A"), contentType: "text/vcard" })).status, 201);
	assert.equal((await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "b.vcf", sourceKey: "people:bob:mine" }, body: card("b", "Bob B"), contentType: "text/vcard" })).status, 201);
	const res = await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "b.vcf", sourceKey: "people:bob:a" }, body: card("b", "Overwritten"), contentType: "text/vcard" });
	assert.equal(res.status, 409);
	assert.match(sqlite.prepare("select body from dav_cards where user_id = 'bob' and name = 'b.vcf'").get().body, /Bob B/);
	// The repeat on its own name still replaces, as before.
	assert.equal((await call(env, secret, "PUT", "contacts", { query: { userId: "bob", name: "a.vcf", sourceKey: "people:bob:a" }, body: card("a", "Imported A2"), contentType: "text/vcard" })).status, 200);
});

test("B8: conta importada não usa todos os domínios, a menos que o pedido diga", async (t) => {
	const { env, sqlite } = await world(t);
	const { secret } = await credential(env, ["accounts"]);
	assert.equal((await call(env, secret, "POST", "accounts", { json: { email: "carol@example.com", sourceKey: "google:user:carol" } })).status, 201);
	assert.equal(sqlite.prepare("select use_all_domains v from mailboxes where id = 'mbx_carol'").get().v, 0);
	assert.equal((await call(env, secret, "POST", "accounts", { json: { email: "dave@example.com", sourceKey: "google:user:dave", useAllDomains: true } })).status, 201);
	assert.equal(sqlite.prepare("select use_all_domains v from mailboxes where id = 'mbx_dave'").get().v, 1);
});

test("A3: domínio recém-registrado pela própria credencial não vira destino interno; só caixa ou apelido que existe", async (t) => {
	const { env, sqlite } = await world(t);
	// What `POST domains` (scope accounts) would leave behind: an unclaimed hostname, now the issuer's, still pending.
	sqlite.exec("INSERT INTO domains (id, user_id, hostname, zone_id, status, receiving_provider, created_at) VALUES ('dom-evil', 'admin', 'attacker.test', 'manual', 'pending', 'none', 1)");
	const { secret } = await credential(env, ["settings"]);
	const res = await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "x@attacker.test" } });
	assert.equal(res.status, 422);
	assert.equal((await res.json()).code, "external_forwarding_refused");
	// An address on the company domain that no mailbox or alias answers is not internal either.
	assert.equal((await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "nobody@example.com" } })).status, 422);
	const filter = await call(env, secret, "POST", "filters", { json: { mailboxId: "mb-bob", sourceKey: "gmail:bob:filter:9", matchField: "email", matchOperator: "contains", matchValue: "x", destination: "forward", forwardTo: "x@attacker.test" } });
	assert.equal(filter.status, 422);
	assert.equal(sqlite.prepare("select forwarding_email from users where id = 'bob'").get().forwarding_email, null);
	// An alias of a mailbox on the company domain is internal.
	sqlite.exec("INSERT INTO mailbox_aliases (id, mailbox_id, domain_id, local_part, created_at) VALUES ('als-1', 'mb-admin', 'dom-1', 'contato', 1)");
	assert.equal((await call(env, secret, "POST", "forwarding", { json: { userId: "bob", address: "Contato@example.com" } })).status, 200);
});
