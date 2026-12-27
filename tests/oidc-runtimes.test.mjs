import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import test, { after } from "node:test";
import { loadFixture } from "./helpers/fixtures.mjs";

const fixture = await loadFixture({ name: "oidc-vercel-env", entryPoint: "server/runtime/vercel-env.ts", mocks: {} });
const vercel = await fixture.import();
after(() => fixture.dispose());

const oidc = {
	COWORKINC_OIDC_ISSUER: "https://idp.example.com/realms/x",
	COWORKINC_OIDC_CLIENT_ID: "mailflare",
	COWORKINC_OIDC_CLIENT_SECRET: "secret",
	COWORKINC_OIDC_LABEL: "Acme ID",
	COWORKINC_OIDC_REQUIRED_CLAIMS: '{"idp":"github"}',
	COWORKINC_PASSWORD_LOGIN: "off",
};

test("Vercel hands the single sign-on settings to the code", () => {
	const env = vercel.createVercelEnv({
		DATABASE_URL: "postgres://user:pass@db.example.com/mail",
		S3_BUCKET: "mail",
		S3_REGION: "eu-west-1",
		S3_ACCESS_KEY_ID: "AKIATEST",
		S3_SECRET_ACCESS_KEY: "secret",
		CRON_SECRET: "cron",
		APP_URL: "https://mail.example.com",
		...oidc,
	});
	for (const [name, value] of Object.entries(oidc)) assert.equal(env[name], value, name);
});

// Cloudflare Workers has no Node built-ins unless a build asks for them, and Vercel's edge-style
// bundles are as strict: the sign-in code may use only Web APIs (fetch, crypto.subtle, URL, jose).
const files = [
	...readdirSync(new URL("../src/lib/auth/oidc/", import.meta.url)).map((f) => `src/lib/auth/oidc/${f}`),
	"src/lib/auth/password-policy.ts",
	"src/app/api/auth/oidc/start/route.ts",
	"src/app/api/auth/oidc/callback/route.ts",
	"src/app/api/auth/oidc/complete/route.ts",
	"src/app/api/settings/oidc/route.ts",
];

test("the sign-in code uses only Web APIs", () => {
	for (const file of files) {
		const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
		assert.doesNotMatch(source, /from "node:|require\(|\bBuffer\b|from "(crypto|fs|path|http|https)"/, file);
		const env = source.match(/process\.env\.\w+/g) ?? [];
		for (const use of env) assert.equal(use, "process.env.NODE_ENV", `${file} reads ${use}; settings must come through env`);
	}
});

test("calls to the provider never follow a redirect", () => {
	const source = readFileSync(new URL("../src/lib/auth/oidc/protocol.ts", import.meta.url), "utf8");
	assert.doesNotMatch(source, /redirect: "follow"/);
	assert.equal((source.match(/redirect: "manual"/g) ?? []).length, 2);
});
