import assert from "node:assert/strict";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({
	name: "sso-accounts-ui-utils",
	entryPoint: "src/app/(admin)/sso-accounts/utils.ts",
	mocks: {
		"@/lib/auth/client": "export async function authFetch(url, init){globalThis.ssoUi.calls.push({url, init}); return globalThis.ssoUi.respond(url, init)}",
	},
});
const { BindError, bindErrorText, bindFailure, bindOidcAccount, loadSsoAccounts, unlinkedAccounts } = await fixture.import();
after(() => { delete globalThis.ssoUi; fixture.dispose(); });

function respond(status, body, headers = {}) {
	globalThis.ssoUi = { calls: [], respond: () => Response.json(body, { status, headers }) };
}

const t = (key, vars) => (vars ? `${key} ${JSON.stringify(vars)}` : key);

test("only accounts with no bound identity are offered for linking, whatever the uncovered reason says", () => {
	const data = {
		oidc: true,
		accounts: [{ userId: "u-bound" }, { userId: "u-admin-bound" }],
		uncovered: [
			{ userId: "u-free", email: "a@x", isPrimaryAdmin: false, reason: "unbound" },
			{ userId: "u-bound", email: "b@x", isPrimaryAdmin: false, reason: "unmonitored" },
			// With offboarding off every active account is uncovered with the same reason, bound or not.
			{ userId: "u-off", email: "c@x", isPrimaryAdmin: false, reason: "offboarding_disabled" },
			{ userId: "u-admin-bound", email: "d@x", isPrimaryAdmin: true, reason: "primary_admin_exempt" },
		],
	};
	assert.deepEqual(unlinkedAccounts(data).map((row) => row.userId), ["u-free", "u-off"]);
	assert.deepEqual(unlinkedAccounts({ oidc: false, accounts: [], uncovered: null }), []);
});

test("loading asks for the least events and reports when single sign-on is off", async () => {
	respond(200, { oidc: true, accounts: [], uncovered: [{ userId: "u1", email: "a@x", isPrimaryAdmin: false, reason: "unbound" }], events: [] });
	const loaded = await loadSsoAccounts();
	assert.equal(globalThis.ssoUi.calls[0].url, "/api/admin/oidc/accounts?events=1");
	assert.deepEqual(loaded, { oidcEnabled: true, unlinked: [{ userId: "u1", email: "a@x", isPrimaryAdmin: false, reason: "unbound" }] });
	respond(200, { oidc: false, accounts: [], uncovered: null });
	assert.deepEqual(await loadSsoAccounts(), { oidcEnabled: false, unlinked: [] });
	respond(403, { error: "Forbidden" });
	await assert.rejects(loadSsoAccounts(), /Forbidden/);
});

test("binding posts the trimmed subject with the step-up token and does not bounce to sign-in on a 401", async () => {
	respond(200, { ok: true });
	await bindOidcAccount("u1", "  abc123  ", "sup-token-1");
	const { url, init } = globalThis.ssoUi.calls[0];
	assert.equal(url, "/api/admin/oidc/accounts");
	assert.equal(init.method, "POST");
	assert.equal(init.redirectOnUnauthorized, false);
	assert.deepEqual(JSON.parse(init.body), { userId: "u1", action: "bind", subject: "abc123", stepUpToken: "sup-token-1" });
});

test("a refused proof keeps its code for the confirmation dialog", async () => {
	respond(401, { error: "Verification failed", code: "verification_failed" });
	await assert.rejects(bindOidcAccount("u1", "abc", "sup-token-1"), (error) => error instanceof BindError && error.kind === "verification" && error.code === "verification_failed");
});

test("conflicts, a missing account and a rate limit are told apart and translated", async () => {
	respond(409, { error: "This provider identity is bound to another account" });
	await assert.rejects(bindOidcAccount("u1", "abc", "tok-12345"), (error) => {
		assert.equal(error.kind, "conflict");
		assert.equal(bindErrorText(error, t), "ssoAccounts.error.conflict");
		return true;
	});
	assert.equal(bindErrorText(bindFailure(404, { error: "Not found" }, null), t), "ssoAccounts.error.notFound");
	assert.equal(bindErrorText(bindFailure(400, { error: "Invalid request" }, null), t), "ssoAccounts.error.invalid");
	assert.equal(bindErrorText(bindFailure(500, {}, null), t), "ssoAccounts.error.failed");
	respond(429, { error: "Too many attempts", code: "rate_limited" }, { "Retry-After": "60" });
	await assert.rejects(bindOidcAccount("u1", "abc", "tok-12345"), (error) => {
		assert.equal(error.kind, "rate_limited");
		assert.equal(error.retryAfter, 60);
		assert.equal(bindErrorText(error, t), 'ssoAccounts.error.rateLimitedWait {"seconds":60}');
		return true;
	});
	assert.equal(bindErrorText(bindFailure(429, {}, null), t), "authError.rateLimited");
	assert.equal(bindErrorText(new Error("boom"), t), "ssoAccounts.error.failed");
});
