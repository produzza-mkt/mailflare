import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { startIdp } from "./helpers/oidc-idp.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "node_modules", ".cache", "oidc-protocol", "bundle.mjs");
await build({
	stdin: {
		contents: ['export * from "./src/lib/auth/oidc/protocol";', 'export * from "./src/lib/auth/oidc/config";'].join("\n"),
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
const oidc = await import(pathToFileURL(outfile).href);

let idp;
let config;
const redirectUri = "https://mail.test/api/auth/oidc/callback";
const configFor = (provider, requiredClaims = { idp: "github" }) => ({
	issuer: provider.issuer,
	clientId: provider.clientId,
	clientSecret: provider.clientSecret,
	label: "SSO",
	requiredClaims,
});

before(async () => {
	idp = await startIdp();
	config = configFor(idp);
});
after(async () => {
	await idp.close();
});

async function start(provider = idp, cfg = config) {
	const discovery = await oidc.getDiscovery(cfg);
	const verifier = oidc.randomToken();
	const url = oidc.buildAuthorizationUrl(discovery, cfg, {
		redirectUri,
		state: "st1",
		nonce: "n1",
		codeChallenge: await oidc.pkceChallenge(verifier),
	});
	return { discovery, verifier, url };
}

test("PKCE S256 matches the RFC 7636 appendix B vector", async () =>
	assert.equal(await oidc.pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"));

test("randomToken is base64url of the requested size and never repeats", () => {
	const a = oidc.randomToken();
	assert.match(a, /^[A-Za-z0-9_-]{43}$/);
	assert.notEqual(a, oidc.randomToken());
	assert.match(oidc.randomToken(16), /^[A-Za-z0-9_-]{22}$/);
});

test("discovery is fetched lazily, cached for an hour, and a failure is not cached", async () => {
	oidc.resetOidcDiscoveryCache();
	const t0 = Date.now();
	idp.state.down = true;
	await assert.rejects(oidc.getDiscovery(config, t0), (e) => e.reason === "discovery");
	idp.state.down = false;
	const before = idp.state.discoveryCalls;
	const a = await oidc.getDiscovery(config, t0);
	const b = await oidc.getDiscovery(config, t0 + 59 * 60_000);
	assert.equal(a, b);
	assert.equal(idp.state.discoveryCalls, before + 1);
	await oidc.getDiscovery(config, t0 + 61 * 60_000);
	assert.equal(idp.state.discoveryCalls, before + 2);
});

test("a discovery document for another issuer, or with an http endpoint on a public host, is refused", async () => {
	oidc.resetOidcDiscoveryCache();
	const wrongIssuer = await startIdp({ discovery: { issuer: "https://evil.test/realms/test" } });
	const publicHttp = await startIdp({ discovery: { token_endpoint: "http://example.com/t" } });
	const publicJwks = await startIdp({ discovery: { jwks_uri: "http://example.com/certs" } });
	const missing = await startIdp({ discovery: { authorization_endpoint: undefined } });
	try {
		for (const provider of [wrongIssuer, publicHttp, publicJwks, missing]) {
			await assert.rejects(oidc.getDiscovery(configFor(provider)), (e) => e instanceof oidc.OidcError && e.reason === "discovery");
		}
	} finally {
		await Promise.all([wrongIssuer, publicHttp, publicJwks, missing].map((p) => p.close()));
	}
});

test("buildAuthorizationUrl carries state, nonce, S256 challenge, redirect_uri, client_id, scope openid and response_type code", async () => {
	oidc.resetOidcDiscoveryCache();
	const { url } = await start();
	const parsed = new URL(url);
	assert.equal(`${parsed.origin}${parsed.pathname}`, `${idp.issuer}/auth`);
	const q = parsed.searchParams;
	assert.equal(q.get("response_type"), "code");
	assert.equal(q.get("client_id"), idp.clientId);
	assert.equal(q.get("redirect_uri"), redirectUri);
	assert.equal(q.get("scope"), "openid");
	assert.equal(q.get("state"), "st1");
	assert.equal(q.get("nonce"), "n1");
	assert.equal(q.get("code_challenge_method"), "S256");
	assert.match(q.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
});

test("exchangeCode sends client_secret_basic and the PKCE verifier and returns the id_token", async () => {
	oidc.resetOidcDiscoveryCache();
	const { discovery, verifier, url } = await start();
	const { code } = await idp.authorize(url);
	const { idToken } = await oidc.exchangeCode(discovery, config, { code, redirectUri, codeVerifier: verifier });
	assert.equal(idToken.split(".").length, 3);
	// a code works once
	await assert.rejects(oidc.exchangeCode(discovery, config, { code, redirectUri, codeVerifier: verifier }), (e) => e.reason === "token_exchange");
	// wrong verifier
	const second = await idp.authorize(url);
	await assert.rejects(
		oidc.exchangeCode(discovery, config, { code: second.code, redirectUri, codeVerifier: oidc.randomToken() }),
		(e) => e.reason === "token_exchange",
	);
	// wrong client secret (basic auth is checked)
	const third = await idp.authorize(url);
	await assert.rejects(
		oidc.exchangeCode(discovery, { ...config, clientSecret: "wrong" }, { code: third.code, redirectUri, codeVerifier: verifier }),
		(e) => e.reason === "token_exchange",
	);
	// wrong redirect uri
	const fourth = await idp.authorize(url);
	await assert.rejects(
		oidc.exchangeCode(discovery, config, { code: fourth.code, redirectUri: "https://evil.test/cb", codeVerifier: verifier }),
		(e) => e.reason === "token_exchange",
	);
	// no id_token
	idp.state.omitIdToken = true;
	try {
		const fifth = await idp.authorize(url);
		await assert.rejects(oidc.exchangeCode(discovery, config, { code: fifth.code, redirectUri, codeVerifier: verifier }), (e) => e.reason === "token_exchange");
	} finally {
		idp.state.omitIdToken = false;
	}
});

test("exchangeCode reports token_exchange when the IdP is down", async () => {
	oidc.resetOidcDiscoveryCache();
	const { discovery, verifier, url } = await start();
	const { code } = await idp.authorize(url);
	idp.state.down = true;
	try {
		await assert.rejects(oidc.exchangeCode(discovery, config, { code, redirectUri, codeVerifier: verifier }), (e) => e.reason === "token_exchange");
	} finally {
		idp.state.down = false;
	}
});

const now = Math.floor(Date.now() / 1000);
const cases = [
	["valid", {}, null],
	["wrong signature", { signWith: "other" }, "id_token"],
	["algorithm none", { alg: "none" }, "id_token"],
	["HS256 confusion", { alg: "HS256" }, "id_token"],
	["wrong issuer", { claims: { iss: "https://evil.test/realms/x" } }, "id_token"],
	["wrong audience", { claims: { aud: "other" } }, "id_token"],
	["azp of another client", { claims: { azp: "other" } }, "claims"],
	["several audiences, no azp", { claims: { aud: ["mailflare", "account"], azp: undefined } }, "claims"],
	["several audiences, own azp", { claims: { aud: ["mailflare", "account"] } }, null],
	["expired", { claims: { exp: now - 3600, iat: now - 7200 } }, "id_token"],
	["not yet valid", { claims: { nbf: now + 3600 } }, "id_token"],
	["wrong nonce", { claims: { nonce: "x" } }, "claims"],
	["no nonce", { claims: { nonce: undefined } }, "id_token"],
	["no subject", { claims: { sub: undefined } }, "id_token"],
	["empty subject", { claims: { sub: "" } }, "id_token"],
	["numeric subject", { claims: { sub: 42 } }, "id_token"],
	["subject of 256 characters", { claims: { sub: "a".repeat(256) } }, "id_token"],
	["subject of 255 characters", { claims: { sub: "a".repeat(255) } }, null],
	["required claim missing", { claims: { idp: undefined } }, "claims"],
	["required claim different", { claims: { idp: "google" } }, "claims"],
];

for (const [name, options, reason] of cases) {
	test(`verifyIdToken: ${name}`, async () => {
		oidc.resetOidcDiscoveryCache();
		const discovery = await oidc.getDiscovery(config);
		const token = await idp.signToken({ nonce: "n1", ...options.claims }, options);
		const check = oidc.verifyIdToken(discovery, config, token, await oidc.sha256Hex("n1"));
		if (reason === null) {
			const result = await check;
			assert.equal(result.issuer, idp.issuer);
			assert.equal(result.subject, options.claims?.sub ?? "kc-owner");
		} else {
			await assert.rejects(check, (e) => e instanceof oidc.OidcError && e.reason === reason && e.message === reason);
		}
	});
}

test("verifyIdToken: boolean and number required claims match by type and value", async () => {
	oidc.resetOidcDiscoveryCache();
	const discovery = await oidc.getDiscovery(config);
	const cfg = { ...config, requiredClaims: { idp: "github", mfa: true, level: 2 } };
	const nonceHash = await oidc.sha256Hex("n1");
	const verify = async (claims) => oidc.verifyIdToken(discovery, cfg, await idp.signToken({ nonce: "n1", ...claims }), nonceHash);
	assert.equal((await verify({ mfa: true, level: 2 })).subject, "kc-owner");
	for (const claims of [{ mfa: false, level: 2 }, { mfa: "true", level: 2 }, { mfa: true, level: "2" }, { mfa: true, level: 3 }, { level: 2 }, { mfa: true }]) {
		await assert.rejects(verify(claims), (e) => e.reason === "claims");
	}
});

test("verifyIdToken refuses a token whose JWKS cannot be fetched", async () => {
	oidc.resetOidcDiscoveryCache();
	const fresh = await startIdp();
	const cfg = configFor(fresh);
	const discovery = await oidc.getDiscovery(cfg);
	const token = await fresh.signToken({ nonce: "n1" });
	fresh.state.down = true;
	try {
		await assert.rejects(oidc.verifyIdToken(discovery, cfg, token, await oidc.sha256Hex("n1")), (e) => e.reason === "id_token");
	} finally {
		await fresh.close();
	}
});

test("a full round trip through authorize and exchangeCode verifies", async () => {
	oidc.resetOidcDiscoveryCache();
	const { discovery, verifier, url } = await start();
	const { code, state } = await idp.authorize(url);
	assert.equal(state, "st1");
	const { idToken } = await oidc.exchangeCode(discovery, config, { code, redirectUri, codeVerifier: verifier });
	assert.deepEqual(await oidc.verifyIdToken(discovery, config, idToken, await oidc.sha256Hex("n1")), { issuer: idp.issuer, subject: "kc-owner" });
});

// OpenID Connect Discovery §4.3: an issuer identifier may end in "/" (Auth0, Azure AD v1), and then the
// discovery document and every ID token carry the slash. `options.discovery` is read on every request,
// so the document's issuer can be set once the port is known.
async function withSlashIssuer(fn) {
	const options = { discovery: {} };
	const provider = await startIdp(options);
	options.discovery.issuer = `${provider.issuer}/`;
	try {
		oidc.resetOidcDiscoveryCache();
		await fn(provider);
	} finally {
		await provider.close();
	}
}
const configuredAs = (provider, issuer) =>
	oidc.getOidcConfig({ COWORKINC_OIDC_ISSUER: issuer, COWORKINC_OIDC_CLIENT_ID: provider.clientId, COWORKINC_OIDC_CLIENT_SECRET: provider.clientSecret, COWORKINC_OIDC_REQUIRED_CLAIMS: '{"idp":"github"}' });

test("issuer with a trailing slash, configured with it: a token that carries it verifies, and the identity key has no slash", () =>
	withSlashIssuer(async (provider) => {
		const cfg = configuredAs(provider, `${provider.issuer}/`);
		assert.equal(cfg.issuer, provider.issuer);
		const discovery = await oidc.getDiscovery(cfg);
		const token = await provider.signToken({ nonce: "n1", iss: `${provider.issuer}/` });
		assert.deepEqual(await oidc.verifyIdToken(discovery, cfg, token, await oidc.sha256Hex("n1")), { issuer: provider.issuer, subject: "kc-owner" });
	}));

test("issuer with a trailing slash, configured without it: a token that carries it verifies", () =>
	withSlashIssuer(async (provider) => {
		const cfg = configuredAs(provider, provider.issuer);
		const discovery = await oidc.getDiscovery(cfg);
		const token = await provider.signToken({ nonce: "n1", iss: `${provider.issuer}/` });
		assert.deepEqual(await oidc.verifyIdToken(discovery, cfg, token, await oidc.sha256Hex("n1")), { issuer: provider.issuer, subject: "kc-owner" });
	}));

test("issuer with a trailing slash: a token whose iss lacks the slash is refused", () =>
	withSlashIssuer(async (provider) => {
		const cfg = configuredAs(provider, `${provider.issuer}/`);
		const discovery = await oidc.getDiscovery(cfg);
		const token = await provider.signToken({ nonce: "n1", iss: provider.issuer });
		await assert.rejects(oidc.verifyIdToken(discovery, cfg, token, await oidc.sha256Hex("n1")), (e) => e instanceof oidc.OidcError && e.reason === "id_token");
	}));

test("issuer without a trailing slash: a token whose iss adds one is refused", async () => {
	oidc.resetOidcDiscoveryCache();
	const discovery = await oidc.getDiscovery(config);
	const token = await idp.signToken({ nonce: "n1", iss: `${idp.issuer}/` });
	await assert.rejects(oidc.verifyIdToken(discovery, config, token, await oidc.sha256Hex("n1")), (e) => e instanceof oidc.OidcError && e.reason === "id_token");
});

test("a slash-terminated discovery document that names another host is still refused", async () => {
	oidc.resetOidcDiscoveryCache();
	const options = { discovery: { issuer: "https://evil.test/realms/test/" } };
	const provider = await startIdp(options);
	try {
		const cfg = configuredAs(provider, `${provider.issuer}/`);
		await assert.rejects(oidc.getDiscovery(cfg), (e) => e instanceof oidc.OidcError && e.reason === "discovery");
		// The same server under another host name is another issuer.
		options.discovery.issuer = `${provider.issuer.replace("127.0.0.1", "localhost")}/`;
		await assert.rejects(oidc.getDiscovery(cfg), (e) => e instanceof oidc.OidcError && e.reason === "discovery");
	} finally {
		await provider.close();
	}
});
