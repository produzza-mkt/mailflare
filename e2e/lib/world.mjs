// The single-install world (scenario group A) and helpers shared by the scenario files.
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RUN_DIR, Session, ax, compose, login, secrets, startApp, web, waitFor, sleep } from "./stack.mjs";
import { issuerOf } from "./authentik.mjs";

export const DOMAIN = "e2e.test";
export const HOST = "mail.e2e.test";
export const ADMIN = `admin@${DOMAIN}`;

/** Environment of the single install: tenancy off, plan team, IMAP + submission with the run's cert, OIDC to Authentik. */
export function singleEnv(overrides = {}) {
	const s = secrets();
	return {
		APP_URL: `https://${HOST}`,
		TRUST_PROXY: "1",
		MAIL_HOSTNAME: "mx.e2e.test",
		SMTP_INBOUND_PORT: "25",
		SMTP_TLS_KEY: "/certs/leaf.key",
		SMTP_TLS_CERT: "/certs/fullchain.pem",
		IMAP_ENABLED: "1",
		SUBMISSION_ENABLED: "1",
		SMTP_URL: "smtp://mailpit:1025",
		INBOUND_WEBHOOK_SECRET: s.WEBHOOK_SECRET,
		MAILFLARE_LICENSE_PLAN: "team",
		SPAM_DOMAIN_AGE_CHECK: "0",
		OIDC_ISSUER: issuerOf("single"),
		OIDC_CLIENT_ID: s.OIDC.single.clientId,
		OIDC_CLIENT_SECRET: s.OIDC.single.clientSecret,
		OIDC_BUTTON_LABEL: "Authentik",
		OIDC_AUTO_PROVISION: "1",
		OIDC_OFFBOARDING: "1",
		OIDC_BACKCHANNEL_LOGOUT: "1",
		OIDC_ACCESS_CHECK_MINUTES: "5",
		OIDC_REVOCATION_GRACE_MINUTES: "0",
		OIDC_OFFBOARDING_MAX_PER_HOUR: "50",
		...overrides,
	};
}

/** Reads the app's SQLite database from inside its container (read-only). */
export function sql(query, { db = "/data/mailflare.sqlite" } = {}) {
	const code = `const D=require('better-sqlite3');const d=new D(process.argv[1],{readonly:true,fileMustExist:true});console.log(JSON.stringify(d.prepare(process.argv[2]).all()))`;
	const r = ax(["node", "-e", code, db, query]);
	return JSON.parse(r.stdout.trim().split("\n").at(-1));
}

const STATE = join(RUN_DIR, "single-state.json");
export function loadState() { return existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : null; }
export function saveState(state) { writeFileSync(STATE, JSON.stringify(state, null, 2)); }

/** First-run setup through the public API, exactly as /setup's form posts it. */
export async function runSetup(host = HOST, domain = DOMAIN) {
	const s = secrets();
	const res = await web({
		host,
		method: "POST",
		path: "/api/auth/register",
		headers: { Origin: `https://${host}`, "Sec-Fetch-Site": "same-origin" },
		body: { domain, skipDns: true, username: "admin", password: s.ADMIN_PASSWORD, resetEmail: "reset@ops.invalid", enableSending: true, name: "Admin" },
	});
	return res;
}

/** Brings the single install to a known state: started, set up, a domain active, one ordinary user, app passwords. */
export async function ensureSingle({ env = {}, fresh = false } = {}) {
	let state = loadState();
	if (fresh || !state) {
		await startApp({ env: singleEnv(env), volume: "mfe2e-single", wait: "http" });
		const reg = await runSetup();
		if (reg.status !== 200 && !/already/i.test(reg.text)) throw new Error(`setup -> ${reg.status} ${reg.text}`);
		state = await seedSingle();
		saveState(state);
	} else {
		await startApp({ env: singleEnv(env), volume: "mfe2e-single", wait: "http", recreate: Object.keys(env).length > 0 });
	}
	return state;
}

export async function adminSession() { return login(HOST, ADMIN, secrets().ADMIN_PASSWORD); }

export async function seedSingle() {
	const s = secrets();
	const admin = await adminSession();
	const domains = (await admin.json("GET", "/api/domains")).domains;
	const domainId = domains.find((d) => d.hostname === DOMAIN)?.id;
	if (!domainId) throw new Error(`no domain row: ${JSON.stringify(domains)}`);
	await admin.json("PATCH", `/api/domains/${domainId}`, { dnsSkipped: false });
	// With SMTP_URL set, the "cloudflare" sending choice sends through the SMTP relay (the sink).
	await admin.json("PUT", `/api/domains/${domainId}/sending`, { provider: "cloudflare" });
	await admin.json("PUT", "/api/admin/general", { davEnabled: true, davContactsEnabled: true });
	const users = {};
	for (const name of ["alice", "bob", "carol", "dave", "erin"]) {
		await admin.json("POST", "/api/accounts", { username: name, domainId, password: s.USER_PASSWORD, role: "user" });
		users[name] = { email: `${name}@${DOMAIN}` };
	}
	return { domainId, users };
}

export async function userSession(name) { return login(HOST, `${name}@${DOMAIN}`, secrets().USER_PASSWORD); }

/** Creates an app password for a user with the given protocols; returns the secret. */
export async function appPassword(session, password, protocols, { name = `e2e ${protocols.join("+")}` } = {}) {
	const mailboxes = (await session.json("GET", "/api/mailboxes")).mailboxes;
	const available = (await session.json("GET", "/api/app-passwords")).availableProtocols;
	const missing = protocols.filter((p) => !available.includes(p));
	if (missing.length) throw new Error(`protocols not offered: ${missing.join(",")} (offered ${available.join(",")})`);
	const stepUpToken = await session.stepUp("app_password.create", password);
	const res = await session.json("POST", "/api/app-passwords", { name, protocols, mailboxIds: mailboxes.map((m) => m.id), stepUpToken });
	return { key: res.key, available, mailboxes };
}

/** Delivers a raw message through the signed inbound webhook (v2 signature, as the Cloudflare relay does). */
export async function deliverWebhook({ from, to, raw, host = HOST, secret = secrets().WEBHOOK_SECRET, ts = Math.floor(Date.now() / 1000), sign = true }) {
	const headers = "{}";
	const body = Buffer.from(raw);
	const mac = createHmac("sha256", secret).update(`v2\n${ts}\n${from}\n${to}\n${headers}\n`).update(body).digest("hex");
	return web({
		host,
		method: "POST",
		path: "/api/inbound",
		body,
		headers: { "Content-Type": "message/rfc822", "x-mailflare-from": from, "x-mailflare-to": to, "x-mailflare-headers": headers, "x-mailflare-timestamp": String(ts), ...(sign ? { "x-mailflare-signature": mac } : {}) },
	});
}

export function rawMessage({ from, to, subject, body = "hello", messageId, extraHeaders = [], date = new Date() }) {
	return [
		`From: ${from}`,
		`To: ${to}`,
		`Subject: ${subject}`,
		`Message-ID: ${messageId ?? `<${Math.random().toString(36).slice(2)}@sender.example>`}`,
		`Date: ${date.toUTCString()}`,
		"MIME-Version: 1.0",
		...extraHeaders,
		"Content-Type: text/plain; charset=utf-8",
		"",
		body,
		"",
	].join("\r\n");
}

/** Lists the inbox of a session's mailbox through the web API. */
export async function inbox(session, { limit = 100, extra = "" } = {}) {
	const mailboxes = (await session.json("GET", "/api/mailboxes")).mailboxes;
	const mb = mailboxes[0];
	const messages = [];
	let raw;
	for (let offset = 0; offset < limit; offset += 100) {
		raw = await session.json("GET", `/api/messages?mailboxId=${mb.id}&limit=${Math.min(100, limit - offset)}&offset=${offset}${extra}`);
		messages.push(...(raw.messages ?? []));
		if ((raw.messages ?? []).length < 100) break;
	}
	return { mailbox: mb, messages, total: raw?.total, messageTotal: raw?.messageTotal, raw };
}

export async function eventually(fn, ms = 30_000, every = 500) {
	const deadline = Date.now() + ms;
	let v;
	for (;;) {
		v = await fn();
		if (v || Date.now() > deadline) return v;
		await sleep(every);
	}
}

export { Session, compose, waitFor };
