import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { installSqlite } from "./helpers/fixtures.mjs";

// Fork, rc2 lot L5 (devops docs/plano-seguranca-rc2.md):
// - B7: the flow and result cookies carry the `__Host-` prefix (Secure, Path=/, no Domain), so a sibling subdomain
//   cannot plant a flow of its own (login CSRF). A cookie under the old unprefixed name is ignored: a flow started
//   before the upgrade fails cleanly ("expired") and a new start completes.
// - B11: when the authorization response carries `iss` (RFC 9207) it must be the issuer; without it, it is accepted.
// Real start, callback and handover routes; the provider is a fake behind `fetch`.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { migrations } = JSON.parse(readFileSync(new URL("../src/lib/migrations/bundle.json", import.meta.url), "utf8"));
const schema = "PRAGMA foreign_keys = ON;\n" + migrations.flatMap((migration) => migration.statements).join(";\n");

const mocks = {
	"next/headers": "export async function cookies(){return {get(){return undefined}}}",
	"@/db": "export function getDb(){return globalThis.l5flow.db}",
	"@/lib/cloudflare": "export function getEnv(){return globalThis.l5flow.env}",
	"@/lib/security/server-secret": "export async function getServerSecret(){return 'installation-secret'}",
	"@/lib/auth/rate-limit": "export async function allowLoginAttempt(){return true}",
	"@/lib/auth/origin": "export function isSameOriginRequest(r){return r.headers.get('Sec-Fetch-Site')==='same-origin'} export function isForeignBrowserRequest(){return false} export function hasValidSessionMutationOrigin(){return true}",
	"@/lib/auth/mfa": "export async function verifySecondFactor(){return null}",
	"@/lib/auth/webauthn/credentials": "export async function countPasskeys(){return 0}",
	"@/lib/auth/recovery-codes": "export async function countUnusedRecoveryCodes(){return 0}",
	"@/lib/licenses/service": "export async function getLicenseEntitlements(){return {canManageAccounts:true}}",
	"@/lib/licenses/seats": "export async function getAccountSeatError(){return null}",
	"@/lib/realtime/revision": "export async function getUserMailRevision(){return 7}",
	"@/app/api/accounts/create": "export async function createAccountResponse(){return Response.json({error:'not in these tests'},{status:500})}",
};

const directory = mkdtempSync(join(root, "node_modules", "rc2-oidc-flow-test-"));
after(() => rmSync(directory, { recursive: true, force: true }));
await build({
	stdin: {
		contents: `
			export { GET as start } from "./src/app/api/auth/oidc/start/route.ts";
			export { GET as callback } from "./src/app/api/auth/oidc/callback/route.ts";
			export { POST as handover } from "./src/app/api/auth/oidc/handover/route.ts";
			export { clearOidcProviderCache } from "./src/lib/auth/oidc/provider.ts";
		`,
		resolveDir: root,
		sourcefile: "rc2-oidc-flow-entry.ts",
		loader: "ts",
	},
	outfile: join(directory, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	packages: "external",
	alias: { "@": join(root, "src"), "next/server": "next/server.js" },
	logLevel: "silent",
	plugins: [{ name: "rc2-oidc-flow-mocks", setup(builder) {
		builder.onResolve({ filter: /.*/ }, ({ path }) => (path in mocks ? { path, namespace: "mock" } : undefined));
		builder.onLoad({ filter: /.*/, namespace: "mock" }, ({ path }) => ({ contents: mocks[path], loader: "js" }));
	} }],
});
const app = await import(pathToFileURL(join(directory, "entry.mjs")).href);

// ---- Provider ---------------------------------------------------------------------------------------

const ISSUER = "https://idp.test/application/o/mailflare/";
const CLIENT_ID = "mailflare-client";
const enc = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const rsa = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const JWK = { ...(await crypto.subtle.exportKey("jwk", rsa.publicKey)), kid: "rsa-1", use: "sig" };
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function signJwt(claims) {
	const input = `${enc({ alg: "RS256", kid: "rsa-1", typ: "JWT" })}.${enc(claims)}`;
	const signature = new Uint8Array(await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, rsa.privateKey, new TextEncoder().encode(input)));
	return `${input}.${Buffer.from(signature).toString("base64url")}`;
}

const provider = { lastNonce: null, tokenCalls: 0 };
globalThis.fetch = async (input) => {
	const url = String(input);
	if (url === `${ISSUER.replace(/\/$/, "")}/.well-known/openid-configuration`) {
		return Response.json({ issuer: ISSUER, authorization_endpoint: "https://idp.test/application/o/authorize/", token_endpoint: "https://idp.test/application/o/token/", jwks_uri: `${ISSUER}jwks/`, code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["client_secret_basic"] });
	}
	if (url === `${ISSUER}jwks/`) return Response.json({ keys: [JWK] });
	if (url === "https://idp.test/application/o/token/") {
		provider.tokenCalls += 1;
		const idToken = await signJwt({ iss: ISSUER, sub: "idp-user-bob", aud: CLIENT_ID, exp: nowSeconds() + 300, iat: nowSeconds(), nonce: provider.lastNonce, email: "bob@example.com", email_verified: true });
		return Response.json({ access_token: "at", token_type: "Bearer", id_token: idToken });
	}
	throw new Error(`unexpected fetch ${url}`);
};

// ---- State --------------------------------------------------------------------------------------------

let sqlite;
function setup() {
	sqlite?.close();
	sqlite = installSqlite("l5flow", { schema, extra: {
		env: { APP_URL: "https://mail.test", OIDC_ISSUER: ISSUER, OIDC_CLIENT_ID: CLIENT_ID, OIDC_CLIENT_SECRET: "s3cret" },
	} });
	sqlite.exec(`INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, require_second_factor, totp_enabled, totp_secret, created_at) VALUES
		('admin', 'admin@example.com', 'x', 'Admin', 'admin', 1, 0, 0, NULL, 1),
		('bob', 'bob@example.com', 'x', 'Bob', 'user', 0, 0, 0, NULL, 1);
		INSERT INTO domains (id, user_id, hostname, zone_id, status, created_at) VALUES ('dom-1', 'admin', 'example.com', 'zone-1', 'active', 1);`);
	// bob has no password here, so since rc2 F1 email alone no longer binds him: he is pre-bound, as the operator would.
	sqlite.prepare("INSERT INTO oidc_identities (user_id, issuer, subject, state, bound_at, suspect_count, suspect_ambiguous, disabled_by_offboarding) VALUES ('bob', ?, 'idp-user-bob', 'active', 1, 0, 0, 0)").run(ISSUER);
	provider.tokenCalls = 0;
}
after(() => { sqlite?.close(); delete globalThis.l5flow; });
beforeEach(() => { app.clearOidcProviderCache(); setup(); });

const FLOW = "__Host-ep_oidc_flow";
const RESULT = "__Host-ep_oidc_result";
const setCookies = (response) => response.headers.getSetCookie();
const setCookieLine = (response, name) => setCookies(response).find((line) => line.startsWith(`${name}=`));
const cookieValue = (response, name) => {
	const line = setCookieLine(response, name);
	if (line === undefined) return undefined;
	const pair = line.split(";")[0];
	return decodeURIComponent(pair.slice(pair.indexOf("=") + 1));
};
const cookieHeader = (cookies) => Object.entries(cookies).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
const post = (path, body, headers = {}) => new Request(`https://mail.test${path}`, { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin", ...headers }, body: JSON.stringify(body) });
/** `__Host-` rules (RFC 6265bis 4.1.3.2): Secure, Path=/, no Domain. */
const assertHostCookie = (line, label) => {
	assert.ok(line, `${label}: Set-Cookie present`);
	assert.match(line, /; Secure(;|$)/, `${label}: Secure`);
	assert.match(line, /; Path=\/(;|$)/, `${label}: Path=/`);
	assert.doesNotMatch(line, /; Domain=/i, `${label}: no Domain`);
	assert.match(line, /; HttpOnly(;|$)/, `${label}: HttpOnly`);
};

/** Start a sign-in; the flow cookie as the start set it (whatever its name) and the authorization URL. */
async function start() {
	const response = await app.start(new Request("https://mail.test/api/auth/oidc/start"));
	const location = new URL(response.headers.get("Location"));
	provider.lastNonce = location.searchParams.get("nonce");
	const [pair] = setCookies(response)[0].split(";");
	const index = pair.indexOf("=");
	return { response, location, state: location.searchParams.get("state"), flowName: pair.slice(0, index), flowValue: decodeURIComponent(pair.slice(index + 1)) };
}

const callback = (params, cookies) => app.callback(new Request(`https://mail.test/api/auth/oidc/callback?${new URLSearchParams(params)}`, { headers: { Cookie: cookieHeader(cookies) } }));
const isError = (response) => new URL(response.headers.get("Location"), "https://mail.test").searchParams.get("sso_error");

// ---- B7 ---------------------------------------------------------------------------------------------------

test("B7: start sets the flow cookie as __Host- (Secure, Path=/), and only under that name", async () => {
	const { response } = await start();
	assertHostCookie(setCookieLine(response, FLOW), "flow cookie");
	assert.equal(setCookieLine(response, "ep_oidc_flow"), undefined, "no unprefixed flow cookie");
});

test("B7: a flow cookie without the __Host- prefix is ignored (expired), even when validly signed", async () => {
	const { state, flowValue } = await start();
	const response = await callback({ code: "good-code", state }, { ep_oidc_flow: flowValue });
	assert.equal(response.status, 303);
	assert.equal(isError(response), "expired");
	assert.equal(provider.tokenCalls, 0, "no code exchange for an ignored cookie");
});

test("B7: the result cookie is __Host-, and one without the prefix is ignored by the handover", async () => {
	const { state, flowValue } = await start();
	const response = await callback({ code: "good-code", state }, { [FLOW]: flowValue });
	assert.equal(isError(response), null, `callback succeeded (${response.headers.get("Location")})`);
	const resultLine = setCookieLine(response, RESULT);
	assertHostCookie(resultLine, "result cookie");
	assert.equal(setCookieLine(response, "ep_oidc_result"), undefined, "no unprefixed result cookie");
	const clearedFlow = setCookieLine(response, FLOW);
	assertHostCookie(clearedFlow, "flow cookie cleared");
	assert.match(clearedFlow, /Max-Age=0/);

	const claimed = await app.handover(post("/api/auth/oidc/handover", { kind: "login" }, { Cookie: cookieHeader({ ep_oidc_result: cookieValue(response, RESULT) }) }));
	assert.equal(claimed.status, 401);
	assert.equal((await claimed.json()).code, "expired");
	const clearedResult = setCookieLine(claimed, RESULT);
	assertHostCookie(clearedResult, "result cookie cleared");
	assert.match(clearedResult, /Max-Age=0/);
});

test("B7: a flow started before the upgrade (old cookie name and path) fails cleanly, and a new start completes", async () => {
	const { state, flowValue } = await start();
	// What a browser holding a pre-upgrade flow sends: only the old name.
	const stale = await callback({ code: "good-code", state }, { ep_oidc_flow: flowValue });
	assert.equal(stale.status, 303);
	assert.equal(stale.headers.get("Location"), "/login?sso_error=expired");
	const cleared = setCookieLine(stale, FLOW);
	assertHostCookie(cleared, "flow cookie cleared on the expired path");
	assert.match(cleared, /Max-Age=0/);

	const fresh = await start();
	const response = await callback({ code: "good-code", state: fresh.state }, { ep_oidc_flow: flowValue, [FLOW]: fresh.flowValue });
	assert.equal(isError(response), null, `restarted sign-in completes (${response.headers.get("Location")})`);
	assert.ok(cookieValue(response, RESULT), "result cookie set");
	assert.equal(provider.tokenCalls, 1);
});

// ---- B11 --------------------------------------------------------------------------------------------------

test("B11: an `iss` that is not the issuer is refused before the code exchange", async () => {
	const { state, flowName, flowValue } = await start();
	const response = await callback({ code: "good-code", state, iss: "https://evil.test/application/o/mailflare/" }, { [flowName]: flowValue });
	assert.equal(isError(response), "invalid");
	assert.equal(provider.tokenCalls, 0, "the code is not exchanged");
});

test("B11: an `iss` that differs only by the trailing slash, or is empty, is refused", async () => {
	for (const iss of [ISSUER.replace(/\/$/, ""), ""]) {
		app.clearOidcProviderCache();
		const { state, flowName, flowValue } = await start();
		const response = await callback({ code: "good-code", state, iss }, { [flowName]: flowValue });
		assert.equal(isError(response), "invalid", `iss=${JSON.stringify(iss)}`);
	}
	assert.equal(provider.tokenCalls, 0);
});

test("B11: a provider error response with a foreign `iss` is refused as invalid, not shown as cancelled", async () => {
	const { state, flowName, flowValue } = await start();
	const response = await callback({ error: "access_denied", state, iss: "https://evil.test/" }, { [flowName]: flowValue });
	assert.equal(isError(response), "invalid");
});

test("B11: `iss` equal to the issuer is accepted", async () => {
	const { state, flowName, flowValue } = await start();
	const response = await callback({ code: "good-code", state, iss: ISSUER }, { [flowName]: flowValue });
	assert.equal(isError(response), null, `accepted (${response.headers.get("Location")})`);
	assert.equal(provider.tokenCalls, 1);
});

test("B11: a response without `iss` is still accepted", async () => {
	const { state, flowName, flowValue } = await start();
	const response = await callback({ code: "good-code", state }, { [flowName]: flowValue });
	assert.equal(isError(response), null, `accepted (${response.headers.get("Location")})`);
	assert.equal(provider.tokenCalls, 1);
});
