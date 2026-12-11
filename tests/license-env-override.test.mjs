import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// MAILFLARE_LICENSE_PLAN keeps an install on team or pro without a license row or a Paymug request.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-license-env-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
const communityRow = { id: "default", state: "inactive", plan: "community", features: "[]", seatLimit: 1, instanceId: "i1", instanceUrl: null, activatedAt: null, validatedAt: null, licenseKeyHash: null };
const mocks = {
	"drizzle-orm": "export const eq=()=>0;",
	"@/db/schema": "export const licenseSettings=new Proxy({}, {get:(_,k)=>String(k)});",
	"@/db": "const rows={from(){return rows},where(){return rows},limit(){return Promise.resolve(globalThis.__rows)}};export function getDb(){globalThis.__dbCalls++;return {select(){return rows}}}",
};
await build({
	entryPoints: [join(root, "src/lib/licenses/service.ts")],
	outfile: join(outDir, "service.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	packages: "external",
	alias: { "@": join(root, "src") },
	plugins: [{
		name: "mock-deps",
		setup(builder) {
			const names = Object.keys(mocks).map((name) => name.replace(/[/.-]/g, "\$&")).join("|");
			builder.onResolve({ filter: new RegExp(`^(${names})$`) }, (args) => ({ path: args.path, namespace: "mock" }));
			builder.onLoad({ filter: /.*/, namespace: "mock" }, (args) => ({ contents: mocks[args.path], loader: "js" }));
		},
	}],
	logLevel: "silent",
});
const { getLicenseStatus, getLicenseEntitlements, activateLicense, validateLicense, deactivateLicense } = await import(pathToFileURL(join(outDir, "service.mjs")).href);

const realFetch = globalThis.fetch;
let fetchCalls = 0;
globalThis.fetch = async () => { fetchCalls++; throw new Error("network must not be used"); };
after(() => { globalThis.fetch = realFetch; });
const setup = () => { globalThis.__rows = [communityRow]; globalThis.__dbCalls = 0; fetchCalls = 0; };

test("unset keeps community behaviour", async () => {
	setup();
	for (const env of [{}, { MAILFLARE_LICENSE_PLAN: "" }]) {
		assert.deepEqual(await getLicenseEntitlements(env), {
			plan: "community", canCustomizeBranding: false, canManageAccounts: false, canShareMailboxes: false, accountSeatLimit: null, canForwardEmail: false,
		});
		assert.equal((await getLicenseStatus(env)).managedByEnv, undefined);
	}
	assert.ok(globalThis.__dbCalls > 0);
});

test("team unlocks every entitlement with unlimited seats and no database", async () => {
	setup();
	const env = { MAILFLARE_LICENSE_PLAN: "team" };
	assert.deepEqual(await getLicenseEntitlements(env), {
		plan: "team", canCustomizeBranding: true, canManageAccounts: true, canShareMailboxes: true, accountSeatLimit: null, canForwardEmail: true,
	});
	const status = await getLicenseStatus(env);
	assert.equal(status.active, true);
	assert.equal(status.plan, "team");
	assert.equal(status.seatLimit, null);
	assert.equal(status.managedByEnv, true);
	assert.equal(globalThis.__dbCalls, 0);
});

test("pro is active with unlimited seats; the value is trimmed and case-insensitive", async () => {
	setup();
	const entitlements = await getLicenseEntitlements({ MAILFLARE_LICENSE_PLAN: " Pro " });
	assert.equal(entitlements.plan, "pro");
	assert.equal(entitlements.canManageAccounts, true);
	assert.equal(entitlements.canShareMailboxes, false);
	assert.equal(entitlements.accountSeatLimit, null);
});

test("an invalid value is ignored", async () => {
	setup();
	for (const value of ["enterprise", "community", "true", "1"]) {
		const entitlements = await getLicenseEntitlements({ MAILFLARE_LICENSE_PLAN: value });
		assert.equal(entitlements.plan, "community", value);
		assert.equal(entitlements.canManageAccounts, false, value);
	}
});

test("no Paymug request is made while the override is on", async () => {
	setup();
	const env = { MAILFLARE_LICENSE_PLAN: "team" };
	await assert.rejects(activateLicense(env, "key", "https://mail.example.com", "team"), /server configuration/);
	await assert.rejects(validateLicense(env, "key", "https://mail.example.com"), /server configuration/);
	await assert.rejects(deactivateLicense(env), /server configuration/);
	assert.equal(fetchCalls, 0);
	assert.equal(globalThis.__dbCalls, 0);
});
