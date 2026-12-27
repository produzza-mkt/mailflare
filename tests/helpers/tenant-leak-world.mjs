// Black-box world for the cross-tenant leak tests (tests/tenant-leak-*.test.mjs).
//
// It boots the built self-hosted server (dist/server.mjs) as a child process with multi-tenancy on, creates two
// tenants with the shipped CLI (dist/tenancy-cli.mjs), and seeds both through the public surface only: setup link,
// first-run registration, login, the JSON API, inbound SMTP. Nothing here imports app or tenancy internals.
//
// The two tenants collide on purpose: same local parts, same passwords, same object names.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectTlsClient } from "./imap-client.mjs";
import { connectSmtpPlain, connectSmtpTls } from "./smtp-client.mjs";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const serverPath = join(root, "dist", "server.mjs");
export const cliPath = join(root, "dist", "tenancy-cli.mjs");
/**
 * Why a suite skips. The suites boot three servers (about three minutes), so they are opt-in: plain
 * `node --test tests/*.test.mjs` skips them. Run them with `MAILFLARE_TENANT_LEAK=1 node --test tests/tenant-leak-*.test.mjs`
 * after a build. `node:test` prints the reason next to every skipped test.
 */
/**
 * Container mode (e2e harness): `TENANT_LEAK_DOCKER_IMAGE=<image>` boots that Docker image instead of dist/server.mjs,
 * with /data on a throwaway named volume and the ports published on loopback. The CLI runs in the same image against
 * the same volume, and the server log is `docker logs`. The tests are unchanged; what cannot work across the container
 * boundary (booting a second server from a host directory) fails with a message that says so.
 */
export const dockerImage = process.env.TENANT_LEAK_DOCKER_IMAGE || null;
const dockerVolumes = new Map();
function dockerVolume(dataDir) {
	if (!dockerVolumes.has(dataDir)) {
		const name = `mfe2e-leak-${process.pid}-${dockerVolumes.size}-${Date.now().toString(36)}`;
		spawnSync("docker", ["volume", "create", "--label", "mfe2e=1", name], { encoding: "utf8" });
		dockerVolumes.set(dataDir, name);
	}
	return dockerVolumes.get(dataDir);
}
/**
 * Inside the container, a loopback sink of the host is reached through host.docker.internal. AUTHENTIK_URL stays as it
 * is, because the plugin takes plain http only on loopback: see `loopbackPorts` in bootWorld.
 */
const toContainerArg = (arg) => (dockerImage && !arg.startsWith("AUTHENTIK_URL=") ? arg.replace(/(smtp|http):\/\/127\.0\.0\.1:/g, "$1://host.docker.internal:") : arg);

export const skipReason = !["1", "true", "yes"].includes((process.env.MAILFLARE_TENANT_LEAK ?? "").toLowerCase())
	? "opt-in: MAILFLARE_TENANT_LEAK=1 node --test tests/tenant-leak-*.test.mjs (boots the built server three times)"
	: dockerImage || (existsSync(serverPath) && existsSync(cliPath))
		? false
		: "dist/server.mjs is not built (node scripts/generate-docs-bundle.mjs && MAILFLARE_RUNTIME=node npx next build && node scripts/build-server.mjs)";

/**
 * Lines of the server log that show tenant code running outside any tenant's context. The server logs every
 * TenantContextError where it is created (src/lib/tenancy), so one swallowed by its caller still shows here.
 */
export function contextErrors(world) {
	return world.server.log().split(/\r?\n/).filter((line) => /TenantContextError|No tenant in context/.test(line));
}

// A throwaway self-signed certificate for localhost / 127.0.0.1 (test-only key, valid until 2126).
export const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgGyTm1waMFUbsc1Jy
r1It0jmkZGJw5vkk2nhKLVIjd+ehRANCAASokqdNNVDan/Vs2nT74Vb5WjhWC+ec
1HNjvtUgXytXvzQbGjCW3QqNmWTVjaab3Py5seCAKHoSTMx2GoxSH61W
-----END PRIVATE KEY-----
`;
export const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBnDCCAUGgAwIBAgIUXz1HTAaI9Lio5PZ4tEybmi0wxpAwCgYIKoZIzj0EAwIw
FDESMBAGA1UEAwwJbG9jYWxob3N0MCAXDTI2MTIxMTA2MjExOVoYDzIxMjYxMTE3
MDYyMTE5WjAUMRIwEAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjO
PQMBBwNCAASokqdNNVDan/Vs2nT74Vb5WjhWC+ec1HNjvtUgXytXvzQbGjCW3QqN
mWTVjaab3Py5seCAKHoSTMx2GoxSH61Wo28wbTAdBgNVHQ4EFgQUiToNPcnwS8a3
RfbHeLKtZ0eonp4wHwYDVR0jBBgwFoAUiToNPcnwS8a3RfbHeLKtZ0eonp4wDwYD
VR0TAQH/BAUwAwEB/zAaBgNVHREEEzARgglsb2NhbGhvc3SHBH8AAAEwCgYIKoZI
zj0EAwIDSQAwRgIhAI9U9R+/nkPTgIiPPblJ1r31YHgKvGs+wxb97kE+bFJTAiEA
9tcad3mBbhtghkxgbzHuYPuG2h31em82Y/AQfyyUW8E=
-----END CERTIFICATE-----
`;

export const TENANCY_KEY = "tenant-leak-suite-key-0123456789abcdef";
export const PASSWORD = "Collide-Pass-123";
export const USER_PASSWORD = "Collide-User-456";

/** The two tenants. Same local parts and passwords; distinct hosts and mail domains. */
export const TENANTS = {
	a: { id: "alpha", host: "a.test", domain: "a.test", webhookSecret: "webhook-secret-alpha-0123456789" },
	b: { id: "beta", host: "b.test", domain: "b.test", webhookSecret: "webhook-secret-beta-0123456789" },
};

async function freePort() {
	return new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const { port } = server.address();
			server.close(() => resolve(port));
		});
	});
}

export function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * One raw HTTP/1.1 request with full control over Host and every other header (fetch would not allow it).
 * Resolves `{ status, headers, body (Buffer), text, json(), cookies, ms }`.
 */
export function http(port, { method = "GET", host, path = "/", headers = {}, body, timeout = 30_000 } = {}) {
	return new Promise((resolve, reject) => {
		const started = process.hrtime.bigint();
		const payload = body === undefined ? undefined : Buffer.isBuffer(body) ? body : typeof body === "string" ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
		const finalHeaders = { ...headers };
		if (host !== undefined && !Object.keys(finalHeaders).some((name) => name.toLowerCase() === "host")) finalHeaders.Host = host;
		if (payload && !Object.keys(finalHeaders).some((name) => name.toLowerCase() === "content-type") && !Buffer.isBuffer(body) && typeof body !== "string") finalHeaders["Content-Type"] = "application/json";
		if (payload) finalHeaders["Content-Length"] = String(payload.length);
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: finalHeaders, agent: false, setHost: false, timeout }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => {
				const buffer = Buffer.concat(chunks);
				const text = buffer.toString("utf8");
				const setCookie = res.headers["set-cookie"] ?? [];
				const cookies = {};
				for (const line of setCookie) {
					const [pair] = line.split(";");
					const at = pair.indexOf("=");
					cookies[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
				}
				resolve({
					status: res.statusCode,
					headers: res.headers,
					body: buffer,
					text,
					cookies,
					ms: Number(process.hrtime.bigint() - started) / 1e6,
					json() {
						try { return JSON.parse(text); } catch { return undefined; }
					},
				});
			});
			res.on("error", reject);
		});
		req.on("timeout", () => req.destroy(new Error(`HTTP ${method} ${host}${path} timed out`)));
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

/** Raw bytes on a fresh TCP connection to the HTTP port; resolves with everything the server sent before closing. */
export function rawHttp(port, text, { ms = 5000 } = {}) {
	return new Promise((resolve) => {
		const socket = netConnect({ host: "127.0.0.1", port });
		let data = "";
		const timer = setTimeout(() => socket.destroy(), ms);
		socket.on("connect", () => socket.write(text));
		socket.on("data", (chunk) => { data += chunk.toString("latin1"); });
		socket.on("close", () => { clearTimeout(timer); resolve(data); });
		socket.on("error", () => {});
	});
}

export function cli(dataDir, args) {
	if (dockerImage) {
		const result = spawnSync("docker", ["run", "--rm", "-v", `${dockerVolume(dataDir)}:/data`, "-e", "DATA_DIR=/data", "-e", `MAILFLARE_TENANCY_KEY=${TENANCY_KEY}`, dockerImage, "node", "dist/tenancy-cli.mjs", ...args.map(toContainerArg)], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
		if (result.status !== 0) throw new Error(`tenancy-cli ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
		return result.stdout;
	}
	const result = spawnSync(process.execPath, [cliPath, ...args], {
		cwd: root,
		env: { ...process.env, DATA_DIR: dataDir, MAILFLARE_TENANCY_KEY: TENANCY_KEY },
		encoding: "utf8",
	});
	if (result.status !== 0) throw new Error(`tenancy-cli ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	return result.stdout;
}

/** Boots dist/server.mjs on loopback high ports with tenancy on. Returns `{ ports, dataDir, log(), stop() }`. */
/** Boots dist/server.mjs; `tenancy: false` boots a single-tenant install, `nodeArgs` go before the script (--env-file). */
export async function bootServer({ dataDir, extraEnv = {}, tenancy = true, nodeArgs = [] }) {
	const ports = {
		http: await freePort(),
		smtp: await freePort(),
		imap: await freePort(),
		submission: await freePort(),
	};
	const certDir = join(dataDir, "..", "cert");
	mkdirSync(certDir, { recursive: true });
	writeFileSync(join(certDir, "key.pem"), TEST_KEY);
	writeFileSync(join(certDir, "cert.pem"), TEST_CERT);
	const env = {
		PATH: process.env.PATH,
		SystemRoot: process.env.SystemRoot,
		TEMP: process.env.TEMP,
		TMP: process.env.TMP,
		DATA_DIR: dataDir,
		...(tenancy ? { MAILFLARE_TENANCY: "1", MAILFLARE_TENANCY_KEY: TENANCY_KEY } : {}),
		NODE_ENV: "production",
		MAILFLARE_RUNTIME: "node",
		HOST: "127.0.0.1",
		PORT: String(ports.http),
		SMTP_INBOUND_PORT: String(ports.smtp),
		SMTP_INBOUND_HOST: "127.0.0.1",
		SMTP_TLS_KEY: join(certDir, "key.pem"),
		SMTP_TLS_CERT: join(certDir, "cert.pem"),
		MAIL_HOSTNAME: "mx.shared.test",
		IMAP_ENABLED: "1",
		IMAP_PORT: String(ports.imap),
		IMAP_STARTTLS_PORT: "0",
		IMAP_HOST: "127.0.0.1",
		SUBMISSION_ENABLED: "1",
		SUBMISSION_PORT: "0",
		SUBMISSIONS_PORT: String(ports.submission),
		SUBMISSION_HOST: "127.0.0.1",
		SPAM_DOMAIN_AGE_CHECK: "0",
		...extraEnv,
	};
	if (dockerImage) return bootContainer({ dataDir, env, ports, certDir, tenancy, nodeArgs });
	const child = spawn(process.execPath, [...nodeArgs, serverPath], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
	let output = "";
	child.stdout.on("data", (chunk) => { output += chunk.toString(); });
	child.stderr.on("data", (chunk) => { output += chunk.toString(); });
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const deadline = Date.now() + 90_000;
	while (!/SMTP submission listening/.test(output)) {
		if (child.exitCode !== null) throw new Error(`server exited during boot:\n${output}`);
		if (Date.now() > deadline) {
			child.kill();
			throw new Error(`server did not boot in time:\n${output}`);
		}
		await sleep(200);
	}
	return {
		ports,
		dataDir,
		child,
		log: () => output,
		/** Output written since `mark` (a previous `log().length`). */
		since: (mark) => output.slice(mark),
		async stop() {
			if (child.exitCode === null) {
				child.kill();
				await Promise.race([exited, sleep(5000)]);
				if (child.exitCode === null) child.kill("SIGKILL");
			}
		},
	};
}

/** Container-mode boot: same environment, listeners on 0.0.0.0 inside, published on the same loopback ports outside. */
async function bootContainer({ dataDir, env, ports, certDir, tenancy, nodeArgs }) {
	if (!tenancy || nodeArgs.length) throw new Error("container mode: booting a second server from a host directory with --env-file is not supported (not run in container mode)");
	const run = (args) => spawnSync("docker", args, { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
	const inner = { http: 3000, smtp: 2525, imap: 993, submission: 465 };
	const cenv = {
		...Object.fromEntries(Object.entries(env).filter(([k]) => !["PATH", "SystemRoot", "TEMP", "TMP"].includes(k))),
		DATA_DIR: "/data",
		HOST: "0.0.0.0",
		PORT: String(inner.http),
		SMTP_INBOUND_HOST: "0.0.0.0",
		SMTP_INBOUND_PORT: String(inner.smtp),
		IMAP_HOST: "0.0.0.0",
		IMAP_PORT: String(inner.imap),
		SUBMISSION_HOST: "0.0.0.0",
		SUBMISSIONS_PORT: String(inner.submission),
		SMTP_TLS_KEY: "/tmp/leakcert/key.pem",
		SMTP_TLS_CERT: "/tmp/leakcert/cert.pem",
	};
	const name = `mfe2e-leak-${process.pid}-${Date.now().toString(36)}`;
	const created = run(["create", "--name", name, "--label", "mfe2e=1", "--add-host", "host.docker.internal:host-gateway", ...(process.env.TENANT_LEAK_DOCKER_NETWORK ? ["--network", process.env.TENANT_LEAK_DOCKER_NETWORK] : []), ...(process.env.TENANT_LEAK_DOCKER_DNS ? ["--dns", process.env.TENANT_LEAK_DOCKER_DNS] : []), "-v", `${dockerVolume(dataDir)}:/data`,
		"-p", `127.0.0.1:${ports.http}:${inner.http}`, "-p", `127.0.0.1:${ports.smtp}:${inner.smtp}`, "-p", `127.0.0.1:${ports.imap}:${inner.imap}`, "-p", `127.0.0.1:${ports.submission}:${inner.submission}`,
		...Object.entries(cenv).flatMap(([k, v]) => ["-e", `${k}=${v}`]), dockerImage]);
	if (created.status !== 0) throw new Error(`docker create failed: ${created.stderr}`);
	run(["cp", certDir, `${name}:/tmp/leakcert`]);
	const started = run(["start", name]);
	if (started.status !== 0) throw new Error(`docker start failed: ${started.stderr}`);
	// One stream in arrival order (stdout + stderr concatenated would shift every `since(mark)` offset as stdout grows).
	const log = () => spawnSync(`docker logs ${name} 2>&1`, { shell: true, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).stdout ?? "";
	const deadline = Date.now() + 120_000;
	while (!/SMTP submission listening/.test(log())) {
		if (Date.now() > deadline) throw new Error(`container did not boot in time:\n${log()}`);
		await sleep(500);
	}
	let stopped = false;
	return {
		ports,
		dataDir,
		child: { exitCode: null, kill() {} },
		log,
		since: (mark) => log().slice(mark),
		/** Makes 127.0.0.1:<port> inside the container reach the same port of the host. */
		forwardLoopback(port) {
			const code = `require("net").createServer((c)=>{const h=require("net").connect(${port},"host.docker.internal");c.pipe(h).pipe(c);c.on("error",()=>h.destroy());h.on("error",()=>c.destroy())}).listen(${port},"127.0.0.1")`;
			const res = run(["exec", "-d", name, "node", "-e", code]);
			if (res.status !== 0) throw new Error(`port forward failed: ${res.stderr}`);
		},
		async stop() {
			if (stopped) return;
			stopped = true;
			run(["rm", "-f", name]);
			run(["volume", "rm", "-f", dockerVolume(dataDir)]);
		},
	};
}

/** A logged-in client of one tenant: session token as cookie, same-origin header for mutations. */
export class TenantClient {
	constructor(port, host, token) {
		this.port = port;
		this.host = host;
		this.token = token;
	}
	req(method, path, { body, headers = {}, host = this.host, token = this.token } = {}) {
		return http(this.port, {
			method,
			host,
			path,
			body,
			headers: { ...(token ? { Cookie: `ep_session=${token}` } : {}), "Sec-Fetch-Site": "same-origin", ...headers },
		});
	}
	get(path, options) { return this.req("GET", path, options); }
	post(path, body, options = {}) { return this.req("POST", path, { ...options, body }); }
	put(path, body, options = {}) { return this.req("PUT", path, { ...options, body }); }
	async json(method, path, body, options) {
		const res = await this.req(method, path, { ...options, body });
		if (res.status >= 300) throw new Error(`${method} ${this.host}${path} -> ${res.status} ${res.text.slice(0, 400)}`);
		return res.json();
	}
	async stepUp(action, password) {
		const res = await this.json("POST", "/api/auth/step-up", { password, action });
		return res.stepUpToken;
	}
}

export async function login(port, host, email, password) {
	const res = await http(port, { method: "POST", host, path: "/api/auth/login", body: { email, password } });
	if (res.status !== 200) throw new Error(`login ${email} on ${host} -> ${res.status} ${res.text.slice(0, 300)}`);
	return new TenantClient(port, host, res.json().token);
}

/** Delivers a message over the shared inbound SMTP listener. Resolves with the per-command replies. */
export async function smtpDeliver(port, { from, to, raw, ehlo = "sender.example" }) {
	const client = await connectSmtpPlain(port);
	const replies = {};
	try {
		replies.greeting = await client.reply(15_000);
		replies.ehlo = await client.cmd(`EHLO ${ehlo}`);
		replies.mail = await client.cmd(`MAIL FROM:<${from}>`, 15_000);
		replies.rcpt = [];
		for (const address of [].concat(to)) replies.rcpt.push(await client.cmd(`RCPT TO:<${address}>`, 15_000));
		if (replies.rcpt.some((reply) => reply.code < 300)) {
			replies.data = await client.cmd("DATA");
			replies.end = await client.data(raw.replace(/\r?\n/g, "\r\n").replace(/^\./gm, ".."), 30_000);
		}
		await client.cmd("QUIT").catch(() => undefined);
	} finally {
		client.end();
	}
	return replies;
}

export function rawMessage({ from, to, subject, body = "hello", extraHeaders = "" }) {
	return [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Message-ID: <${Math.random().toString(36).slice(2)}@sender.example>`,
		`Date: ${new Date().toUTCString()}`,
		"MIME-Version: 1.0",
		...(extraHeaders ? [extraHeaders] : []),
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	].join("\r\n");
}

export function imapConnect(port) {
	return connectTlsClient(port, TEST_CERT);
}
export function submissionConnect(port) {
	return connectSmtpTls(port, TEST_CERT);
}

/** Polls `fn` until it returns a truthy value or the time runs out (then returns the last value). */
export async function eventually(fn, { ms = 15_000, every = 300 } = {}) {
	const deadline = Date.now() + ms;
	let value;
	for (;;) {
		value = await fn();
		if (value || Date.now() > deadline) return value;
		await sleep(every);
	}
}

/**
 * What a browser does with a setup link (rc2 B4): the token travels in the link's fragment, and the page at
 * /_mailflare/setup posts it back as a form. A token in the query string is refused.
 */
export function openSetup(port, host, token) {
	return http(port, { method: "POST", host, path: "/_mailflare/setup", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `token=${encodeURIComponent(token)}` });
}

async function seedTenant(server, tenant, { setupToken }) {
	const port = server.ports.http;
	const { host, domain } = tenant;
	const gate = await openSetup(port, host, setupToken);
	const setupCookie = gate.cookies.__mailflare_setup;
	if (!setupCookie) throw new Error(`setup link for ${host} gave no cookie (${gate.status})`);
	const reg = await http(port, {
		method: "POST",
		host,
		path: "/api/auth/register",
		headers: { Cookie: `__mailflare_setup=${setupCookie}` },
		body: { domain, skipDns: true, username: "admin", password: PASSWORD, resetEmail: "reset@external.example", enableSending: false, name: "Admin" },
	});
	if (reg.status !== 200) throw new Error(`register on ${host} -> ${reg.status} ${reg.text}`);
	// The setup gate is lifted once the first admin exists; the registry notices that within a few seconds.
	const lifted = await eventually(async () => (await http(port, { host, path: "/api/setup/status" })).status !== 404, { ms: 30_000, every: 250 });
	if (!lifted) throw new Error(`setup gate of ${host} was never lifted`);

	const admin = await login(port, host, `admin@${domain}`, PASSWORD);
	const domains = (await admin.json("GET", "/api/domains")).domains;
	const domainId = domains.find((row) => row.hostname === domain)?.id;
	if (!domainId) throw new Error(`no domain row on ${host}: ${JSON.stringify(domains)}`);
	// Confirming the DNS records by hand makes the manually added domain active, so inbound mail routes to it.
	await admin.json("PATCH", `/api/domains/${domainId}`, { dnsSkipped: false });
	await admin.json("POST", "/api/accounts", { username: "user", domainId, password: USER_PASSWORD, role: "user" });
	const user = await login(port, host, `user@${domain}`, USER_PASSWORD);
	const adminMailboxes = (await admin.json("GET", "/api/mailboxes")).mailboxes;
	const adminMailbox = adminMailboxes.find((row) => row.localPart === "admin") ?? adminMailboxes[0];
	const userMailboxes = (await user.json("GET", "/api/mailboxes")).mailboxes;
	const userMailbox = userMailboxes.find((row) => row.localPart === "user") ?? userMailboxes[0];

	await admin.json("PUT", "/api/admin/general", { davEnabled: true, davContactsEnabled: true });
	const protocols = (await admin.json("GET", "/api/app-passwords")).availableProtocols;
	const appPassword = (await admin.json("POST", "/api/app-passwords", {
		name: "Collide app password",
		protocols,
		mailboxIds: [adminMailbox.id],
		stepUpToken: await admin.stepUp("app_password.create", PASSWORD),
	})).key;
	const userAppPassword = (await user.json("POST", "/api/app-passwords", {
		name: "Collide app password",
		protocols,
		mailboxIds: [userMailbox.id],
		stepUpToken: await user.stepUp("app_password.create", USER_PASSWORD),
	})).key;
	const apiKey = (await admin.json("POST", "/api/api-keys", {
		name: "Collide api key",
		scopes: ["read", "send", "calendar:read", "calendar:write"],
		mailboxIds: [adminMailbox.id],
		stepUpToken: await admin.stepUp("api_key.create", PASSWORD),
	})).key;
	const feedKey = (await admin.json("POST", "/api/api-keys", { name: "Collide feed", scopes: ["calendar:read"], mailboxIds: [] })).key;
	let mcpKey = null;
	try {
		mcpKey = (await admin.json("POST", "/api/agent/mcp-keys", {
			name: "Collide mcp",
			scopes: ["mcp:read"],
			mailboxIds: [adminMailbox.id],
			stepUpToken: await admin.stepUp("api_key.create", PASSWORD),
		})).key;
	} catch (error) {
		mcpKey = { error: String(error.message ?? error) };
	}

	const event = await admin.json("POST", "/api/calendar/events", {
		title: `Collide event ${tenant.id}`,
		startsAt: new Date(Date.now() + 86_400_000).toISOString(),
		endsAt: new Date(Date.now() + 90_000_000).toISOString(),
	});
	const contact = await admin.json("POST", "/api/contacts", { mailboxId: adminMailbox.id, address: "friend@external.example", displayName: `Collide contact ${tenant.id}` });

	const fileBytes = Buffer.from(`drive file of ${tenant.id} SECRET-${tenant.id.toUpperCase()}`);
	const started = await admin.json("POST", "/api/drive/upload", { name: "collide.txt", size: fileBytes.length, contentType: "text/plain" });
	let driveItem = started.item ?? null;
	if (!driveItem) {
		const put = await admin.req("PUT", `/api/drive/upload/${started.id}?part=1`, { body: fileBytes, headers: { "Content-Type": "application/octet-stream" } });
		if (put.status !== 200) throw new Error(`drive part on ${host} -> ${put.status} ${put.text}`);
		driveItem = (await admin.json("POST", `/api/drive/upload/${started.id}`, {})).item;
	}
	const link = await admin.json("POST", `/api/drive/items/${driveItem.id}/link`, { enabled: true });

	return {
		...tenant,
		protocols,
		domainId,
		admin,
		user,
		adminMailbox,
		userMailbox,
		appPassword,
		userAppPassword,
		apiKey,
		feedKey,
		mcpKey,
		event,
		contact,
		driveItem,
		driveLinkToken: link.linkToken,
		fileBytes,
		setupToken,
	};
}

/**
 * The whole world: a server, tenants A and B seeded with colliding data, and three messages in each tenant
 * (delivered over inbound SMTP, same subjects, so IMAP UIDs 1..3 exist in both).
 */
export async function bootWorld({ extraEnv = {}, configure, loopbackPorts = [] } = {}) {
	const base = mkdtempSync(join(process.env.TENANT_LEAK_TMP ?? tmpdir(), "mailflare-tenant-leak-"));
	const dataDir = join(base, "data");
	mkdirSync(dataDir, { recursive: true });
	const tokens = {};
	for (const [key, tenant] of Object.entries(TENANTS)) {
		const out = cli(dataDir, ["create", tenant.id, "--host", tenant.host, "--domain", tenant.domain]);
		tokens[key] = out.match(/__mailflare_setup=([A-Za-z0-9_-]+)/)?.[1];
		cli(dataDir, ["config", "set", tenant.id, `INBOUND_WEBHOOK_SECRET=${tenant.webhookSecret}`, "MAILFLARE_LICENSE_PLAN=pro"]);
	}
	if (configure) configure((args) => cli(dataDir, args));
	const server = await bootServer({ dataDir, extraEnv });
	for (const port of loopbackPorts) server.forwardLoopback?.(port);
	const world = { server, base, dataDir, port: server.ports.http, cli: (args) => cli(dataDir, args) };
	try {
		world.a = await seedTenant(server, TENANTS.a, { setupToken: tokens.a });
		world.b = await seedTenant(server, TENANTS.b, { setupToken: tokens.b });
		// Delivered concurrently: each inbound message waits on SPF/DKIM lookups, which time out (10 s) without DNS.
		await Promise.all(["a", "b"].flatMap((key) => [1, 2, 3].map(async (i) => {
			const t = world[key];
			const raw = rawMessage({ from: "sender@sender.example", to: `admin@${t.domain}`, subject: `Collide subject ${i}`, body: `Body ${i} of ${t.id} SECRET-${t.id.toUpperCase()}-${i}` });
			const replies = await smtpDeliver(server.ports.smtp, { from: "sender@sender.example", to: `admin@${t.domain}`, raw });
			if (replies.end?.code !== 250) throw new Error(`seed delivery to ${t.domain} failed: ${JSON.stringify(replies)}`);
		})));
		// One message with an attachment per tenant, so attachment and blob ids exist.
		await Promise.all(["a", "b"].map(async (key) => {
			const t = world[key];
			const raw = [
				"From: sender@sender.example",
				`To: admin@${t.domain}`,
				"Subject: Collide attachment",
				`Message-ID: <att-${t.id}-${Date.now()}@sender.example>`,
				`Date: ${new Date().toUTCString()}`,
				"MIME-Version: 1.0",
				'Content-Type: multipart/mixed; boundary="b1"',
				"",
				"--b1",
				"Content-Type: text/plain; charset=utf-8",
				"",
				`See attached, ${t.id}.`,
				"--b1",
				'Content-Type: application/octet-stream; name="collide.bin"',
				'Content-Disposition: attachment; filename="collide.bin"',
				"Content-Transfer-Encoding: base64",
				"",
				Buffer.from(`ATTACHMENT SECRET-${t.id.toUpperCase()}-ATT`).toString("base64"),
				"--b1--",
				"",
			].join("\r\n");
			const replies = await smtpDeliver(server.ports.smtp, { from: "sender@sender.example", to: `admin@${t.domain}`, raw });
			if (replies.end?.code !== 250) throw new Error(`seed attachment delivery to ${t.domain} failed: ${JSON.stringify(replies)}`);
		}));
		for (const key of ["a", "b"]) {
			const t = world[key];
			const messages = await eventually(async () => {
				const res = await t.admin.get(`/api/messages?mailboxId=${t.adminMailbox.id}&folder=inbox`);
				const list = res.json()?.messages ?? [];
				return list.length >= 4 ? list : null;
			}, { ms: 30_000 });
			if (!messages) throw new Error(`messages never arrived in ${t.id}: ${server.log().slice(-2000)}`);
			t.messages = messages;
		}
	} catch (error) {
		await server.stop();
		error.message += `\n--- server log tail ---\n${server.log().slice(-3000)}`;
		throw error;
	}
	world.stop = async () => {
		await server.stop();
		// TENANT_LEAK_LOG=<dir> keeps each server's output for inspection.
		if (process.env.TENANT_LEAK_LOG) writeFileSync(join(process.env.TENANT_LEAK_LOG, `server-${process.pid}-${Date.now()}.log`), server.log());
		if (!process.env.TENANT_LEAK_KEEP) rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	};
	return world;
}
