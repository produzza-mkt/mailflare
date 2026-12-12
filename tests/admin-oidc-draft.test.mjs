import assert from "node:assert/strict";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

// Fork (rc3-ui): the admin pages "Accounts without SSO" and "Import credentials" keep what the action needs while the
// primary admin confirms at the OIDC provider, and finish it on the way back.
const fixture = await loadFixture({ name: "admin-oidc-draft", entryPoint: "src/components/settings/admin-oidc-draft.ts", mocks: {} });
const { decodeAdminOidcDraft, saveAdminOidcDraft, takeAdminOidcDraft } = await fixture.import();
after(() => { delete globalThis.sessionStorage; fixture.dispose(); });

function storage() {
	const items = new Map();
	globalThis.sessionStorage = { getItem: (key) => items.get(key) ?? null, setItem: (key, value) => items.set(key, String(value)), removeItem: (key) => items.delete(key) };
	return items;
}

test("a saved bind comes back once, for its own page only", () => {
	storage();
	saveAdminOidcDraft({ kind: "oidc_bind", userId: "u1", email: "a@x", subject: "sub-1" });
	assert.equal(takeAdminOidcDraft("import_credential"), null, "another page's kind is not handed over");
	assert.equal(takeAdminOidcDraft("oidc_bind"), null, "and the draft is gone after any read");
	saveAdminOidcDraft({ kind: "oidc_bind", userId: "u1", email: "a@x", subject: "sub-1" });
	const draft = takeAdminOidcDraft("oidc_bind");
	assert.deepEqual({ ...draft, savedAt: 0 }, { kind: "oidc_bind", userId: "u1", email: "a@x", subject: "sub-1", savedAt: 0 });
	assert.equal(takeAdminOidcDraft("oidc_bind"), null);
});

test("a saved credential request comes back with its scopes", () => {
	storage();
	saveAdminOidcDraft({ kind: "import_credential", name: "migration", scopes: ["accounts", "mail"] });
	assert.deepEqual(takeAdminOidcDraft("import_credential").scopes, ["accounts", "mail"]);
});

test("stale, future, malformed or oversized drafts are dropped", () => {
	const now = 1_000_000_000;
	const bind = { kind: "oidc_bind", userId: "u1", email: "a@x", subject: "s" };
	assert.ok(decodeAdminOidcDraft(JSON.stringify({ ...bind, savedAt: now - 60_000 }), now));
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ ...bind, savedAt: now - 11 * 60_000 }), now), null, "older than ten minutes");
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ ...bind, savedAt: now + 5 * 60_000 }), now), null, "from the future");
	assert.equal(decodeAdminOidcDraft("{not json", now), null);
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ ...bind, subject: "x".repeat(192), savedAt: now }), now), null, "subject over the route's limit");
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ ...bind, userId: "", savedAt: now }), now), null);
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ kind: "import_credential", name: "n", scopes: [1], savedAt: now }), now), null);
	assert.equal(decodeAdminOidcDraft(JSON.stringify({ kind: "other", savedAt: now }), now), null);
	assert.equal(decodeAdminOidcDraft(null, now), null);
});
