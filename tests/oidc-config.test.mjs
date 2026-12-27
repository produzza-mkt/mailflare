import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "node_modules", ".cache", "oidc-config", "bundle.mjs");
await build({
	stdin: {
		contents: [
			'export * from "./src/lib/auth/oidc/config";',
			'export * from "./src/lib/auth/password-policy";',
			'export * from "./src/lib/auth/error-codes";',
			'export * from "./src/lib/validators";',
		].join("\n"),
		resolveDir: root,
		loader: "ts",
	},
	outfile,
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	logLevel: "silent",
	alias: { "@": join(root, "src") },
	packages: "external",
});
const { getOidcConfig, withIssuerScheme, isAllowedIdpUrl, isPasswordLoginEnabled, stepUpActionSchema, AUTH_ERROR_MESSAGES } = await import(
	pathToFileURL(outfile).href
);

const good = { COWORKINC_OIDC_ISSUER: "https://kc.test/realms/h", COWORKINC_OIDC_CLIENT_ID: "mf", COWORKINC_OIDC_CLIENT_SECRET: "s" };

/** Run fn with console.warn captured; returns the warning lines. */
function captureWarnings(fn) {
	const original = console.warn;
	const lines = [];
	console.warn = (...args) => lines.push(args.map(String).join(" "));
	try {
		fn();
	} finally {
		console.warn = original;
	}
	return lines;
}

test("OIDC is off without an issuer", () => {
	assert.equal(getOidcConfig({}), null);
	assert.equal(getOidcConfig({ COWORKINC_OIDC_ISSUER: "   ", COWORKINC_OIDC_CLIENT_ID: "mf", COWORKINC_OIDC_CLIENT_SECRET: "s" }), null);
});

test("a complete configuration is normalised", () =>
	assert.deepEqual(
		getOidcConfig({
			COWORKINC_OIDC_ISSUER: " https://kc.test/realms/h/ ",
			COWORKINC_OIDC_CLIENT_ID: "mf",
			COWORKINC_OIDC_CLIENT_SECRET: "s",
			COWORKINC_OIDC_LABEL: " Acme ID ",
			COWORKINC_OIDC_REQUIRED_CLAIMS: '{"idp":"github","n":1,"b":true}',
		}),
		{
			issuer: "https://kc.test/realms/h",
			clientId: "mf",
			clientSecret: "s",
			label: "Acme ID",
			requiredClaims: { idp: "github", n: 1, b: true },
		},
	));

test("the label defaults to SSO and is capped", () => {
	assert.equal(getOidcConfig(good).label, "SSO");
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_LABEL: "   " }).label, "SSO");
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_LABEL: "a".repeat(80) }).label, "a".repeat(40));
	const astral = getOidcConfig({ ...good, COWORKINC_OIDC_LABEL: "😀".repeat(60) }).label;
	assert.equal(Array.from(astral).length, 40);
	assert.ok(astral.isWellFormed(), "the cap never cuts a surrogate pair");
	assert.deepEqual(getOidcConfig(good).requiredClaims, {});
});

test("every half-set or malformed configuration is off, never weaker", () => {
	const warnings = captureWarnings(() => {
		for (const bad of [
			{ COWORKINC_OIDC_ISSUER: "http://kc.example.com" },
			{ COWORKINC_OIDC_ISSUER: "ftp://x" },
			{ COWORKINC_OIDC_CLIENT_ID: "" },
			{ COWORKINC_OIDC_CLIENT_ID: "   " },
			{ COWORKINC_OIDC_CLIENT_SECRET: "" },
			{ COWORKINC_OIDC_CLIENT_SECRET: " \t " },
			{ COWORKINC_OIDC_CLIENT_SECRET: undefined },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: "[1]" },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: "{bad" },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: "null" },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: '"x"' },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: '{"a":{"b":1}}' },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: '{"a":[1]}' },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: '{"a":null}' },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: '{"__proto__":"x"}' },
		])
			assert.equal(getOidcConfig({ ...good, ...bad }), null, JSON.stringify(bad));
	});
	assert.ok(warnings.length > 0, "a bad configuration is warned about");
	assert.ok(getOidcConfig(good), "the baseline is valid");
});

test("a loopback http issuer is allowed", () => {
	assert.ok(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "http://127.0.0.1:8080/realms/t" }));
	assert.ok(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "http://localhost:8080" }));
	assert.ok(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "http://[::1]:8080" }));
});

test("isAllowedIdpUrl accepts https and loopback http only", () => {
	assert.equal(isAllowedIdpUrl("https://idp.test/x"), true);
	assert.equal(isAllowedIdpUrl("http://localhost/x"), true);
	assert.equal(isAllowedIdpUrl("http://idp.test/x"), false);
	assert.equal(isAllowedIdpUrl("ftp://idp.test"), false);
	assert.equal(isAllowedIdpUrl("idp.test"), false);
	assert.equal(isAllowedIdpUrl(""), false);
});

test("a repeated identical bad configuration warns exactly once", async () => {
	// A fresh module instance so the process-wide warning memory starts empty.
	const fresh = await import(`${pathToFileURL(outfile).href}?fresh=once`);
	const bad = { ...good, COWORKINC_OIDC_ISSUER: "http://kc.example.com" };
	const warnings = captureWarnings(() => {
		for (let i = 0; i < 5; i++) assert.equal(fresh.getOidcConfig(bad), null);
	});
	assert.equal(warnings.length, 1);
});

test("warnings never contain the client secret or the required claims", async () => {
	const fresh = await import(`${pathToFileURL(outfile).href}?fresh=leak`);
	const secret = "SECRET-VALUE-9f3a";
	const claim = "CLAIM-VALUE-7c1d";
	const warnings = captureWarnings(() => {
		for (const bad of [
			{ COWORKINC_OIDC_ISSUER: "http://kc.example.com" },
			{ COWORKINC_OIDC_CLIENT_ID: "" },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: `{"a":{"b":"${claim}"}}` },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: `{${claim}` },
			{ COWORKINC_OIDC_REQUIRED_CLAIMS: `["${claim}"]` },
		])
			assert.equal(fresh.getOidcConfig({ ...good, COWORKINC_OIDC_CLIENT_SECRET: secret, ...bad }), null);
	});
	assert.ok(warnings.length >= 3);
	for (const line of warnings) {
		assert.ok(!line.includes(secret), line);
		assert.ok(!line.includes(claim), line);
	}
});

test("COWORKINC_PASSWORD_LOGIN is off only for 'off'", () => {
	for (const [v, on] of [
		[undefined, true],
		["", true],
		["on", true],
		["false", true],
		["off", false],
		[" OFF ", false],
	])
		assert.equal(isPasswordLoginEnabled({ COWORKINC_PASSWORD_LOGIN: v }), on, String(v));
});

test("the new step-up actions and error codes exist", () => {
	assert.equal(stepUpActionSchema.parse("oidc.link"), "oidc.link");
	assert.equal(stepUpActionSchema.parse("oidc.unlink"), "oidc.unlink");
	assert.ok(AUTH_ERROR_MESSAGES.password_login_disabled && AUTH_ERROR_MESSAGES.oidc_failed);
});

test("a bare host gets https, a bare loopback host gets http, a full address is kept", () => {
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "tenant.auth0.com" })?.issuer, "https://tenant.auth0.com");
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "  kc.example.com/realms/h/ " })?.issuer, "https://kc.example.com/realms/h");
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "localhost:8080/realms/t" })?.issuer, "http://localhost:8080/realms/t");
	assert.equal(withIssuerScheme("https://a.test"), "https://a.test");
	assert.equal(withIssuerScheme("http://a.test"), "http://a.test");
	assert.equal(getOidcConfig({ ...good, COWORKINC_OIDC_ISSUER: "http://kc.example.com" }), null, "plain http stays refused");
});

test("the older names without the COWORKINC_ prefix work as a fallback, and the prefixed ones win", () => {
	const old = { OIDC_ISSUER: "https://old.example", OIDC_CLIENT_ID: "old-id", OIDC_CLIENT_SECRET: "old-secret", OIDC_LABEL: "Old" };
	assert.deepEqual(
		{ issuer: getOidcConfig(old).issuer, clientId: getOidcConfig(old).clientId, label: getOidcConfig(old).label },
		{ issuer: "https://old.example", clientId: "old-id", label: "Old" },
	);
	const both = getOidcConfig({ ...old, COWORKINC_OIDC_ISSUER: "https://new.example", COWORKINC_OIDC_CLIENT_ID: "new-id", COWORKINC_OIDC_CLIENT_SECRET: "new-secret" });
	assert.equal(both.issuer, "https://new.example");
	assert.equal(both.clientId, "new-id");
	assert.equal(both.label, "Old", "a prefixed name left unset falls back one by one");
	const blank = getOidcConfig({ ...old, COWORKINC_OIDC_ISSUER: "  " });
	assert.equal(blank.issuer, "https://old.example", "an empty prefixed value counts as unset");
	assert.equal(isPasswordLoginEnabled({ PASSWORD_LOGIN: "off" }), false);
	assert.equal(isPasswordLoginEnabled({ PASSWORD_LOGIN: "off", COWORKINC_PASSWORD_LOGIN: "on" }), true);
});
