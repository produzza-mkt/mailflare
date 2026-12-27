import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { SignJWT, UnsecuredJWT, exportJWK, generateKeyPair } from "jose";

const b64url = (buffer) => buffer.toString("base64url");
const formEncode = (value) => new URLSearchParams({ v: value }).toString().slice(2);

/**
 * A local OpenID provider: discovery, one RS256 key (kid k1) and a code-flow token endpoint.
 * `options.discovery` overrides keys of the discovery document (to test refusals);
 * `state.omitIdToken` makes the token endpoint answer without an id_token.
 */
export async function startIdp(options = {}) {
	const clientId = options.clientId ?? "mailflare";
	const clientSecret = options.clientSecret ?? "stub-secret";
	const main = await generateKeyPair("RS256", { extractable: true });
	const other = await generateKeyPair("RS256", { extractable: true });
	const jwk = { ...(await exportJWK(main.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
	const hmacSecret = randomBytes(32);
	const state = { down: false, discoveryCalls: 0, jwksCalls: 0, tokenCalls: 0, omitIdToken: false };
	const codes = new Map();
	let issuer = "";

	async function signToken(claims = {}, signOptions = {}) {
		const now = Math.floor(Date.now() / 1000);
		const merged = { iss: issuer, aud: clientId, azp: clientId, sub: "kc-owner", iat: now, exp: now + 300, idp: "github", ...claims };
		for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
		const alg = signOptions.alg ?? "RS256";
		if (alg === "none") return new UnsecuredJWT(merged).encode();
		const header = { alg, kid: "k1" };
		if (alg === "HS256") return new SignJWT(merged).setProtectedHeader(header).sign(hmacSecret);
		return new SignJWT(merged).setProtectedHeader(header).sign(signOptions.signWith === "other" ? other.privateKey : main.privateKey);
	}

	const server = createServer(async (req, res) => {
		const send = (status, body) => {
			res.writeHead(status, { "Content-Type": "application/json" });
			res.end(JSON.stringify(body));
		};
		const path = new URL(req.url, issuer).pathname;
		const base = new URL(issuer).pathname;
		if (path === `${base}/.well-known/openid-configuration`) state.discoveryCalls++;
		else if (path === `${base}/certs`) state.jwksCalls++;
		else if (path === `${base}/token`) state.tokenCalls++;
		if (state.down) return send(503, { error: "unavailable" });
		if (req.method === "GET" && path === `${base}/.well-known/openid-configuration`) {
			return send(200, {
				issuer,
				authorization_endpoint: `${issuer}/auth`,
				token_endpoint: `${issuer}/token`,
				jwks_uri: `${issuer}/certs`,
				...options.discovery,
			});
		}
		if (req.method === "GET" && path === `${base}/certs`) return send(200, { keys: [jwk] });
		if (req.method === "POST" && path === `${base}/token`) {
			let raw = "";
			for await (const chunk of req) raw += chunk;
			const form = new URLSearchParams(raw);
			const expected = `Basic ${Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString("base64")}`;
			const entry = codes.get(form.get("code") ?? "");
			const verifierOk =
				entry && form.get("code_verifier") && b64url(createHash("sha256").update(form.get("code_verifier")).digest()) === entry.challenge;
			if (
				req.headers.authorization !== expected ||
				form.get("grant_type") !== "authorization_code" ||
				!entry ||
				entry.used ||
				form.get("redirect_uri") !== entry.redirectUri
			) {
				return send(400, { error: "invalid_grant" });
			}
			entry.used = true;
			if (!verifierOk) return send(400, { error: "invalid_grant" });
			if (state.omitIdToken) return send(200, { access_token: "at", token_type: "Bearer" });
			return send(200, {
				access_token: "at",
				token_type: "Bearer",
				id_token: await signToken({ nonce: entry.nonce, ...entry.options.claims }, entry.options),
			});
		}
		return send(404, { error: "not_found" });
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	issuer = `http://127.0.0.1:${server.address().port}/realms/test`;

	return {
		issuer,
		clientId,
		clientSecret,
		state,
		signToken,
		async authorize(location, authorizeOptions = {}) {
			const url = new URL(location);
			const q = url.searchParams;
			if (q.get("response_type") !== "code") throw new Error("response_type must be code");
			if (!(q.get("scope") ?? "").split(" ").includes("openid")) throw new Error("scope must contain openid");
			if (q.get("code_challenge_method") !== "S256") throw new Error("code_challenge_method must be S256");
			if (q.get("client_id") !== clientId) throw new Error("client_id mismatch");
			const code = randomBytes(16).toString("hex");
			codes.set(code, {
				challenge: q.get("code_challenge"),
				redirectUri: q.get("redirect_uri"),
				nonce: q.get("nonce") ?? undefined,
				options: authorizeOptions,
				used: false,
			});
			return { code, state: q.get("state") };
		},
		close: () => new Promise((resolve) => server.close(resolve)),
	};
}
