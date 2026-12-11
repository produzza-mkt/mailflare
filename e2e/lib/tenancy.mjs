// The tenancy world (scenario group B): one container, MAILFLARE_TENANCY=1, tenants alpha (with its own Authentik
// provider) and beta (no SSO), each with its own host and mail domain.
import { ax, cxJson, login, secrets, startApp, web } from "./stack.mjs";
import { issuerOf } from "./authentik.mjs";

export const TENANTS = {
	alpha: { id: "alpha", host: "mail.alpha.test", domain: "alpha.test", sso: true },
	beta: { id: "beta", host: "mail.beta.test", domain: "beta.test", sso: false },
};

export function tenancyEnv(extra = {}) {
	return {
		MAILFLARE_TENANCY: "1",
		MAILFLARE_TENANCY_KEY: secrets().TENANCY_KEY,
		TRUST_PROXY: "1",
		MAIL_HOSTNAME: "mx.e2e.test",
		SMTP_INBOUND_PORT: "25",
		SMTP_TLS_KEY: "/certs/leaf.key",
		SMTP_TLS_CERT: "/certs/fullchain.pem",
		IMAP_ENABLED: "1",
		SUBMISSION_ENABLED: "1",
		SPAM_DOMAIN_AGE_CHECK: "0",
		...extra,
	};
}

/** Runs the tenancy CLI inside the app container (same DATA_DIR and key as the server). */
export function tcli(args, { allowFail = false } = {}) {
	const r = ax(["node", "dist/tenancy-cli.mjs", ...args], { allowFail });
	return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

export function tenantSettings(key) {
	const s = secrets();
	const t = TENANTS[key];
	const base = [`APP_URL=https://${t.host}`, "SMTP_URL=smtp://mailpit:1025", `INBOUND_WEBHOOK_SECRET=${s.WEBHOOK_SECRET}-${key}`, "MAILFLARE_LICENSE_PLAN=team"];
	if (!t.sso) return base;
	return [...base, `OIDC_ISSUER=${issuerOf(key)}`, `OIDC_CLIENT_ID=${s.OIDC[key].clientId}`, `OIDC_CLIENT_SECRET=${s.OIDC[key].clientSecret}`, "OIDC_BUTTON_LABEL=Authentik", "OIDC_AUTO_PROVISION=1", "OIDC_OFFBOARDING=1", "OIDC_BACKCHANNEL_LOGOUT=1", "OIDC_ACCESS_CHECK_MINUTES=5", "OIDC_REVOCATION_GRACE_MINUTES=0"];
}

export const registerBody = (t) => ({ domain: t.domain, skipDns: true, username: "admin", password: secrets().ADMIN_PASSWORD, resetEmail: "reset@ops.invalid", enableSending: true, name: "Admin" });

/** Creates both tenants by CLI, sets their settings, completes setup through the setup link in a browser. */
export async function bootTenancy({ volume = "mfe2e-tenancy" } = {}) {
	await startApp({ env: tenancyEnv(), volume, wait: "healthy" });
	const out = {};
	for (const [key, t] of Object.entries(TENANTS)) {
		const created = tcli(["create", t.id, "--host", t.host, "--domain", t.domain]);
		const link = created.out.match(/https?:\/\/\S*__mailflare_setup=[A-Za-z0-9_-]+/)?.[0];
		tcli(["config", "set", t.id, ...tenantSettings(key)]);
		tcli(["suspend", t.id]);
		tcli(["activate", t.id]);
		out[key] = { created: created.out.trim().split("\n").slice(-3), link };
	}
	await new Promise((r) => setTimeout(r, 7000));
	for (const [key, t] of Object.entries(TENANTS)) {
		const link = out[key].link?.replace(/^http:/, "https:");
		out[key].browser = cxJson(["node", "/e2e/scripts/browser.mjs", JSON.stringify({ op: "setup-link", link, register: registerBody(t) })], { timeout: 180_000, allowFail: true });
	}
	return out;
}

export async function tenantAdmin(key) {
	const t = TENANTS[key];
	return login(t.host, `admin@${t.domain}`, secrets().ADMIN_PASSWORD);
}

export async function seedTenant(key) {
	const t = TENANTS[key];
	const admin = await tenantAdmin(key);
	const domainId = (await admin.json("GET", "/api/domains")).domains.find((d) => d.hostname === t.domain).id;
	await admin.json("PATCH", `/api/domains/${domainId}`, { dnsSkipped: false });
	await admin.json("PUT", `/api/domains/${domainId}/sending`, { provider: "cloudflare" });
	await admin.json("PUT", "/api/admin/general", { davEnabled: true, davContactsEnabled: true });
	await admin.json("POST", "/api/accounts", { username: "alice", domainId, password: secrets().USER_PASSWORD, role: "user" }).catch(() => null);
	return { admin, domainId };
}

export { web };
