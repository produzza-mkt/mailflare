// Control of the mfe2e Docker stack from the host. No shell: every docker call is spawn with an argument list.
import { spawnSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const E2E_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");
export const COMPOSE_FILE = join(E2E_DIR, "compose.yml");
export const PROJECT = "mfe2e";
export const RUN_DIR = process.env.E2E_RUN_DIR ?? join(tmpdir(), "mfe2e-run");
export const PORTS = { https: 18443, http: 18300, smtp: 18325, imap: 18993, smtps: 18465, submission: 18587, mailpit: 18025, toxiproxy: 18474 };
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

mkdirSync(RUN_DIR, { recursive: true });

/** Secrets generated once per run directory; never committed (they live only in RUN_DIR). */
export function secrets() {
	const file = join(RUN_DIR, "secrets.json");
	if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
	const r = (n = 24) => randomBytes(n).toString("base64url");
	const value = {
		AK_PG_PASS: r(),
		AK_SECRET_KEY: r(48),
		AK_ADMIN_PASSWORD: r(),
		AK_API_TOKEN: r(40),
		WEBHOOK_SECRET: r(32),
		TENANCY_KEY: r(32),
		ADMIN_PASSWORD: `Adm-${r(12)}`,
		USER_PASSWORD: `Usr-${r(12)}`,
		OIDC: {
			single: { clientId: "mf-single", clientSecret: r(40) },
			alpha: { clientId: "mf-alpha", clientSecret: r(40) },
			beta: { clientId: "mf-beta", clientSecret: r(40) },
		},
	};
	writeFileSync(file, JSON.stringify(value, null, 2));
	return value;
}

let currentVolume = process.env.APP_VOLUME ?? "mfe2e-single";
let currentImage = process.env.APP_IMAGE ?? "mailflare-fork:e2e";
export function setAppTarget({ volume, image } = {}) {
	if (volume) currentVolume = volume;
	if (image) currentImage = image;
}
export function appTarget() { return { volume: currentVolume, image: currentImage }; }

function stackEnvFile() {
	const s = secrets();
	const file = join(RUN_DIR, "stack.env");
	writeFileSync(file, [
		`AK_PG_PASS=${s.AK_PG_PASS}`,
		`AK_SECRET_KEY=${s.AK_SECRET_KEY}`,
		`AK_ADMIN_PASSWORD=${s.AK_ADMIN_PASSWORD}`,
		`AK_API_TOKEN=${s.AK_API_TOKEN}`,
		`RUN_DIR=${RUN_DIR.replace(/\\/g, "/")}`,
		"",
	].join("\n"));
	if (!existsSync(join(RUN_DIR, "app.env"))) writeFileSync(join(RUN_DIR, "app.env"), "");
	return file;
}

function run(cmd, args, { input, env, allowFail = false, timeout = 600_000 } = {}) {
	const result = spawnSync(cmd, args, {
		input,
		env: { ...process.env, MSYS_NO_PATHCONV: "1", APP_VOLUME: currentVolume, APP_IMAGE: currentImage, ...env },
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		timeout,
	});
	if (!allowFail && result.status !== 0) {
		throw new Error(`${cmd} ${args.join(" ")} -> ${result.status}\n${result.stderr}\n${result.stdout}`.slice(0, 6000));
	}
	return result;
}

export function docker(args, options) { return run("docker", args, options); }
export function compose(args, options = {}) {
	return run("docker", ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--env-file", stackEnvFile(), ...args], options);
}

/** Runs a command in the clients container. */
export function cx(args, options = {}) {
	return compose(["exec", "-T", "clients", ...args], options);
}
/** Runs a command in the clients container and parses the last stdout line as JSON. */
export function cxJson(args, options = {}) {
	const result = cx(args, options);
	const lines = result.stdout.trim().split(/\r?\n/);
	try {
		return JSON.parse(lines.at(-1));
	} catch {
		throw new Error(`no JSON from ${args.join(" ")}:\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`);
	}
}
/** Runs a command in the app container (as its user). */
export function ax(args, options = {}) {
	return compose(["exec", "-T", "app", ...args], options);
}

export function appContainerId() {
	return compose(["ps", "-q", "app"]).stdout.trim();
}
export function appLogs({ since } = {}) {
	const id = appContainerId();
	if (!id) return "";
	const result = docker(["logs", ...(since ? ["--since", since] : []), id], { allowFail: true });
	return `${result.stdout}${result.stderr}`;
}

export function writeAppEnv(vars) {
	const lines = Object.entries(vars).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${v}`);
	writeFileSync(join(RUN_DIR, "app.env"), `${lines.join("\n")}\n`);
}

export function caPem() {
	const file = join(RUN_DIR, "ca.pem");
	if (!existsSync(file)) {
		const pem = compose(["run", "--rm", "--no-deps", "--entrypoint", "cat", "certs", "/certs/ca.pem"]).stdout;
		writeFileSync(file, pem);
	}
	return readFileSync(file, "utf8");
}

/** Health of the app container as Docker sees it (HEALTHCHECK). */
export function appHealth() {
	const id = appContainerId();
	if (!id) return "absent";
	const r = docker(["inspect", "-f", "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}", id], { allowFail: true });
	return r.stdout.trim();
}

/** (Re)creates the app container with the given env, volume and image; waits for the HTTP port. */
export async function startApp({ env, volume, image, wait = "http", recreate = true, extraComposeEnv = {} } = {}) {
	if (volume) setAppTarget({ volume });
	if (image) setAppTarget({ image });
	docker(["volume", "create", "--label", "mfe2e=1", currentVolume]);
	if (env) writeAppEnv(env);
	compose(["up", "-d", "--no-deps", ...(recreate ? ["--force-recreate"] : []), "app"], { env: extraComposeEnv });
	if (wait === "http") await waitFor(async () => (await rawHttp({ path: "/api/setup/status", host: "mail.e2e.test" }).catch(() => null))?.status < 500, 120_000, "app http");
	if (wait === "healthy") await waitFor(() => appHealth() === "healthy", 180_000, "app healthy");
}

export async function waitFor(fn, ms, what) {
	const deadline = Date.now() + ms;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last;
		} catch (error) {
			last = error;
		}
		await sleep(1000);
	}
	throw new Error(`timed out waiting for ${what}: ${last instanceof Error ? last.message : JSON.stringify(last)}`);
}

function parseResponse(res, started, resolve) {
	const chunks = [];
	res.on("data", (c) => chunks.push(c));
	res.on("end", () => {
		const body = Buffer.concat(chunks);
		const text = body.toString("utf8");
		const cookies = {};
		for (const line of res.headers["set-cookie"] ?? []) {
			const [pair] = line.split(";");
			const at = pair.indexOf("=");
			cookies[pair.slice(0, at).trim()] = pair.slice(at + 1).trim();
		}
		resolve({ status: res.statusCode, headers: res.headers, body, text, cookies, ms: Date.now() - started, json() { try { return JSON.parse(text); } catch { return undefined; } } });
	});
}

/** HTTPS through the stack's TLS proxy, as a client on the Internet would see it (SNI + Host = host). */
export function web({ host = "mail.e2e.test", method = "GET", path = "/", headers = {}, body, timeout = 60_000 } = {}) {
	const payload = body === undefined ? undefined : Buffer.isBuffer(body) || typeof body === "string" ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
	const h = { Host: host, ...headers };
	if (payload && !Object.keys(h).some((k) => k.toLowerCase() === "content-type")) h["Content-Type"] = "application/json";
	if (payload) h["Content-Length"] = String(payload.length);
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const req = httpsRequest({ host: "127.0.0.1", port: PORTS.https, servername: host, ca: caPem(), method, path, headers: h, agent: false, timeout }, (res) => parseResponse(res, started, resolve));
		req.on("timeout", () => req.destroy(new Error(`timeout ${method} ${host}${path}`)));
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

/** Plain HTTP straight to the app's port (bypasses the proxy). */
export function rawHttp({ host = "mail.e2e.test", method = "GET", path = "/", headers = {}, body, timeout = 30_000, port = PORTS.http } = {}) {
	const payload = body === undefined ? undefined : Buffer.isBuffer(body) || typeof body === "string" ? Buffer.from(body) : Buffer.from(JSON.stringify(body));
	const h = { Host: host, ...headers };
	if (payload && !Object.keys(h).some((k) => k.toLowerCase() === "content-type")) h["Content-Type"] = "application/json";
	if (payload) h["Content-Length"] = String(payload.length);
	return new Promise((resolve, reject) => {
		const started = Date.now();
		const req = httpRequest({ host: "127.0.0.1", port, method, path, headers: h, agent: false, setHost: false, timeout }, (res) => parseResponse(res, started, resolve));
		req.on("timeout", () => req.destroy(new Error(`timeout ${method} ${host}${path}`)));
		req.on("error", reject);
		if (payload) req.write(payload);
		req.end();
	});
}

/** A signed-in web session against one host (cookie session, same-origin mutations), over HTTPS via the proxy. */
export class Session {
	constructor(host, token) { this.host = host; this.token = token; }
	req(method, path, { body, headers = {} } = {}) {
		return web({ host: this.host, method, path, body, headers: { ...(this.token ? { Cookie: `ep_session=${this.token}` } : {}), Origin: `https://${this.host}`, "Sec-Fetch-Site": "same-origin", ...headers } });
	}
	async json(method, path, body) {
		const res = await this.req(method, path, { body });
		if (res.status >= 300) throw new Error(`${method} ${this.host}${path} -> ${res.status} ${res.text.slice(0, 500)}`);
		return res.json();
	}
	async stepUp(action, password) { return (await this.json("POST", "/api/auth/step-up", { password, action })).stepUpToken; }
}

export async function login(host, email, password) {
	const res = await web({ host, method: "POST", path: "/api/auth/login", body: { email, password }, headers: { Origin: `https://${host}`, "Sec-Fetch-Site": "same-origin" } });
	if (res.status !== 200) throw new Error(`login ${email}@${host} -> ${res.status} ${res.text.slice(0, 300)}`);
	return new Session(host, res.json().token ?? res.cookies.ep_session);
}

/** Mailpit (outbound sink) API. */
export async function mailpit(path, { method = "GET" } = {}) {
	const res = await rawHttp({ host: "127.0.0.1", port: PORTS.mailpit, path: `/api/v1${path}`, method });
	return res.json();
}
export async function mailpitClear() { await rawHttp({ host: "127.0.0.1", port: PORTS.mailpit, path: "/api/v1/messages", method: "DELETE" }); }
export async function mailpitSearch(query) {
	return (await mailpit(`/search?query=${encodeURIComponent(query)}&limit=500`))?.messages ?? [];
}

/** Toxiproxy control (provider latency / outage for the app only). */
export async function toxi(method, path, body) {
	const res = await rawHttp({ host: "127.0.0.1", port: PORTS.toxiproxy, method, path, body });
	return { status: res.status, body: res.json() ?? res.text };
}
export async function ensureProviderProxy() {
	await toxi("DELETE", "/proxies/authentik");
	const r = await toxi("POST", "/proxies", { name: "authentik", listen: "0.0.0.0:443", upstream: "10.231.77.10:443", enabled: true });
	if (r.status >= 300) throw new Error(`toxiproxy: ${JSON.stringify(r)}`);
}

/** Appends a line of evidence to RUN_DIR/results.ndjson so a crashed run still leaves its findings. */
export function record(scenario, status, detail = {}) {
	const line = JSON.stringify({ at: new Date().toISOString(), scenario, status, ...detail });
	writeFileSync(join(RUN_DIR, "results.ndjson"), `${line}\n`, { flag: "a" });
	console.log(`[record] ${line.slice(0, 2000)}`);
}

export function spawnLive(cmd, args, options = {}) {
	return spawn(cmd, args, { env: { ...process.env, MSYS_NO_PATHCONV: "1", APP_VOLUME: currentVolume, APP_IMAGE: currentImage }, ...options });
}

/** Memory of the app container: cgroup current/peak/limit and the Node process RSS / peak RSS (VmHWM), in MiB. */
export function appMemory() {
	const r = ax(["sh", "-c", "if [ -f /sys/fs/cgroup/memory.current ]; then cat /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.peak /sys/fs/cgroup/memory.max; grep -E '^oom_kill ' /sys/fs/cgroup/memory.events; else d=/sys/fs/cgroup/memory; cat $d/memory.usage_in_bytes $d/memory.max_usage_in_bytes $d/memory.limit_in_bytes; grep -E '^oom_kill ' $d/memory.oom_control; fi; grep -E 'VmRSS|VmHWM|VmSwap' /proc/1/status"], { allowFail: true });
	const lines = r.stdout.trim().split("\n");
	const mib = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) / 1048576) : v);
	const kb = (name) => { const l = lines.find((x) => x.startsWith(name)); return l ? Math.round(Number(l.split(/\s+/)[1]) / 1024) : null; };
	const ev = (name) => { const l = lines.find((x) => x.startsWith(`${name} `)); return l ? Number(l.split(" ")[1]) : null; };
	return { cgroupCurrent: mib(lines[0]), cgroupPeak: mib(lines[1]), cgroupMax: lines[2] === "max" || Number(lines[2]) > 2 ** 60 ? "max" : mib(lines[2]), rss: kb("VmRSS"), rssPeak: kb("VmHWM"), swap: kb("VmSwap"), oomKills: ev("oom_kill") };
}

/** Samples appMemory() every `everyMs` until stop(); returns samples and maxima. */
export function memSampler(everyMs = 3000) {
	const samples = [];
	let stopped = false;
	const loop = (async () => {
		while (!stopped) {
			try { samples.push({ t: Date.now(), ...appMemory() }); } catch { /* container restarting */ }
			await sleep(everyMs);
		}
	})();
	return {
		async stop() {
			if (stopped) return null;
			stopped = true;
			await loop;
			const max = (k) => Math.max(...samples.map((s) => (typeof s[k] === "number" ? s[k] : 0)));
			return { n: samples.length, maxRss: max("rss"), maxRssPeak: max("rssPeak"), maxCgroup: max("cgroupCurrent"), maxCgroupPeak: max("cgroupPeak"), maxSwap: max("swap"), last: samples.at(-1) };
		},
	};
}
