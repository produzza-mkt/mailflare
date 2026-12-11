// Helpers for the offboarding experiments: per-protocol access probes for one person, and the admin listing.
import { cx, cxJson, web, record } from "./stack.mjs";
import { jmapSession } from "./jmap.mjs";
import { HOST, adminSession } from "./world.mjs";

/** One probe of every access path of a person. `creds`: { email, session, appKey, apiKey }. true = access works. */
export async function probeAll(creds) {
	const out = {};
	const t = Date.now();
	out.web = creds.session ? (await web({ host: HOST, path: "/api/auth/me", headers: { Cookie: `ep_session=${creds.session}` } })).status === 200 : null;
	// A user API key works on /api/v1/messages and /api/v1/send (/api/v1/mailboxes is the admin API).
	out.apiKey = creds.apiKey ? (await web({ host: HOST, path: "/api/v1/messages?limit=1", headers: { Authorization: `Bearer ${creds.apiKey}` } })).status === 200 : null;
	if (creds.appKey) {
		out.jmap = (await jmapSession(creds.email, creds.appKey)).status === 200;
		out.dav = (cxJson(["python3", "/e2e/scripts/dav_tool.py", "probe", creds.email, creds.appKey], { allowFail: true }).status ?? 0) === 207;
		out.imapNew = cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", creds.email, creds.appKey], { allowFail: true }).ok === true;
		out.submission = cx(["swaks", "--server", "mx.e2e.test", "--port", "465", "--tls-on-connect", "--auth", "PLAIN", "--auth-user", creds.email, "--auth-password", creds.appKey, "--quit-after", "AUTH"], { allowFail: true }).status === 0;
	}
	out.ms = Date.now() - t;
	return out;
}

export async function oidcListing() {
	const admin = await adminSession();
	return admin.json("GET", "/api/admin/oidc/accounts?events=200");
}

/** State of one account in the listing (matched by email). */
export function stateOf(listing, email) {
	const row = (listing.accounts ?? []).find((a) => (a.email ?? a.address ?? "").toLowerCase() === email.toLowerCase());
	return row ?? null;
}

export function logOffboarding(part, detail) { record("A7", "observed", { part, ...detail }); }
