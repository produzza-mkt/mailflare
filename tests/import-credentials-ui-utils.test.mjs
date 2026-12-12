import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({
	name: "import-credentials-ui-utils",
	entryPoint: "src/app/(admin)/import-credentials/utils.ts",
	mocks: {
		"@/lib/auth/client": "export async function authFetch(url, init){globalThis.importUi.calls.push({url, init}); return globalThis.importUi.respond(url, init)}",
	},
});
const { IMPORT_SCOPE_OPTIONS, importCredentialNeedsStepUp, loadImportApiEnabled, requestImportCredential } = await fixture.import();
after(() => { delete globalThis.importUi; fixture.dispose(); });

function respond(status, body) {
	globalThis.importUi = { calls: [], respond: () => Response.json(body, { status }) };
}

test("every import scope is offered and has a description in every catalog", () => {
	assert.deepEqual(IMPORT_SCOPE_OPTIONS.map((scope) => scope.value), ["accounts", "mail", "settings", "calendar", "contacts", "drive", "sharing", "reconcile"]);
	const en = JSON.parse(readFileSync(new URL("../src/lib/i18n/en.json", import.meta.url), "utf8"));
	for (const scope of IMPORT_SCOPE_OPTIONS) assert.ok(en[scope.descriptionKey]?.trim(), scope.descriptionKey);
	const pt = JSON.parse(readFileSync(new URL("../public/locales/pt-BR.json", import.meta.url), "utf8"));
	for (const key of Object.keys(en).filter((key) => key.startsWith("importCredentials.") || key.startsWith("ssoAccounts."))) assert.ok(pt[key]?.trim(), key);
});

test("only the accounts scope asks for a step-up", () => {
	assert.equal(importCredentialNeedsStepUp(["accounts"]), true);
	assert.equal(importCredentialNeedsStepUp(["mail", "accounts"]), true);
	assert.equal(importCredentialNeedsStepUp(["mail", "drive", "reconcile"]), false);
	assert.equal(importCredentialNeedsStepUp([]), false);
});

test("issuing with the accounts scope sends the step-up token and does not bounce to sign-in on a 401", async () => {
	respond(201, { credential: { id: "imc_1", name: "Google", prefix: "mfi_abcdef", scopes: ["accounts"], expiresAt: "2026-12-13T00:00:00.000Z", allowedIps: null }, secret: "mfi_secret" });
	const issued = await requestImportCredential({ name: "  Google ", scopes: ["accounts"] }, "sup-token-1");
	assert.equal(issued.secret, "mfi_secret");
	assert.equal(issued.credential.id, "imc_1");
	const { url, init } = globalThis.importUi.calls[0];
	assert.equal(url, "/api/admin/import-credentials");
	assert.equal(init.method, "POST");
	assert.equal(init.redirectOnUnauthorized, false);
	assert.deepEqual(JSON.parse(init.body), { name: "Google", scopes: ["accounts"], stepUpToken: "sup-token-1" });
});

test("issuing without the accounts scope sends no token", async () => {
	respond(201, { credential: { id: "imc_2", name: "Mail", prefix: "mfi_x", scopes: ["mail"], expiresAt: "2026-12-13T00:00:00.000Z", allowedIps: null }, secret: "mfi_s2" });
	await requestImportCredential({ name: "Mail", scopes: ["mail"] });
	const { init } = globalThis.importUi.calls[0];
	assert.equal(init.redirectOnUnauthorized, true);
	assert.deepEqual(JSON.parse(init.body), { name: "Mail", scopes: ["mail"] });
});

test("a refused proof keeps its code; other failures keep the server's message", async () => {
	respond(401, { error: "Verification failed", code: "verification_failed" });
	await assert.rejects(requestImportCredential({ name: "x", scopes: ["accounts"] }, "sup-token-1"), (error) => error.code === "verification_failed");
	respond(400, { error: "Not an IP address: x" });
	await assert.rejects(requestImportCredential({ name: "x", scopes: ["mail"] }), (error) => error.message === "Not an IP address: x" && error.code === undefined);
	respond(201, { credential: { id: "imc_3" } });
	await assert.rejects(requestImportCredential({ name: "x", scopes: ["mail"] }), /issue/i);
});

test("the page learns whether the import API is on", async () => {
	respond(200, { enabled: true, credentials: [] });
	assert.equal(await loadImportApiEnabled(), true);
	assert.equal(globalThis.importUi.calls[0].url, "/api/admin/import-credentials");
	respond(200, { enabled: false, credentials: [] });
	assert.equal(await loadImportApiEnabled(), false);
	respond(403, { error: "Forbidden" });
	await assert.rejects(loadImportApiEnabled(), /Forbidden/);
});
