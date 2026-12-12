// B16 adopt, B18 tenant lifecycle, B17 move a tenant out. B16 copies the single-tenant volume (A scenarios) and adopts
// it with the CLI while no server runs on it; B18 and B17 use the tenancy volume of B12 (run b12 first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureUser } from "../lib/authentik.mjs";
import { appHealth, ax, compose, cx, cxJson, docker, login, record, secrets, startApp, web, RUN_DIR } from "../lib/stack.mjs";
import { TENANTS, registerBody, tcli, tenancyEnv, tenantAdmin } from "../lib/tenancy.mjs";
import { DOMAIN, HOST, appPassword, ensureSingle, eventually, inbox, singleEnv, sql, userSession } from "../lib/world.mjs";

const FORK = "mailflare-fork:e2e";
const browser = (args, timeout = 240_000) => cxJson(["node", "/e2e/scripts/browser.mjs", JSON.stringify(args)], { timeout, allowFail: true });

/** The SMTP reply code to RCPT TO for an address (port 25), from swaks' transcript. */
function rcptCode(to) {
	const r = cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", to, "--from", "x@sender.example", "--quit-after", "RCPT"], { allowFail: true });
	// The reply right after the client's RCPT TO line (the last code in the transcript is QUIT's 221).
	const lines = r.stdout.split(/\r?\n/);
	const at = lines.findIndex((l) => /^\s*[~-]>\s*RCPT TO/i.test(l));
	const reply = at >= 0 ? lines.slice(at + 1).find((l) => /^\s*<[~*-]*\s+\d{3}/.test(l)) : null;
	return reply ? Number(reply.match(/(\d{3})/)[1]) : null;
}
function imapLogin(user, key) { return cxJson(["python3", "/e2e/scripts/imap_tool.py", "login", user, key], { allowFail: true }); }
const envFileOf = (vars) => Object.entries(vars).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}=${v}`).join("\n");

test("B16 adopt: a single-tenant install becomes tenant 'single'", { timeout: 1_200_000 }, async () => {
	await ensureSingle();
	const alice = await userSession("alice");
	const { key } = await appPassword(alice, secrets().USER_PASSWORD, ["imap"], { name: "b16 before adopt" });
	const before = { users: sql("select count(*) n from users")[0].n, messages: sql("select count(*) n from messages")[0].n, aliceInbox: (await inbox(alice)).messageTotal, oidcIdentities: sql("select count(*) n from oidc_identities")[0].n };
	// Copy the stopped volume, adopt the copy with the CLI in a one-off container (server not running on it).
	compose(["stop", "app"]);
	docker(["volume", "rm", "-f", "mfe2e-adopt"], { allowFail: true });
	docker(["volume", "create", "--label", "mfe2e=1", "mfe2e-adopt"]);
	docker(["run", "--rm", "--label", "mfe2e=1", "-v", "mfe2e-single:/from:ro", "-v", "mfe2e-adopt:/to", "mfe2e-clients:local", "sh", "-c", "cp -a /from/. /to/"]);
	const envFile = join(RUN_DIR, "adopt.env");
	writeFileSync(envFile, `${envFileOf(singleEnv())}\n`);
	const adopt = docker(["run", "--rm", "--label", "mfe2e=1", "-v", "mfe2e-adopt:/data", "--env-file", envFile, "-e", "DATA_DIR=/data", "-e", `MAILFLARE_TENANCY_KEY=${secrets().TENANCY_KEY}`, FORK, "node", "dist/tenancy-cli.mjs", "adopt", "single", "--host", HOST, "--import-env"], { allowFail: true });
	const adoptOut = `${adopt.stdout}${adopt.stderr}`.trim();
	// Serve the adopted volume with tenancy on.
	await startApp({ env: tenancyEnv(), volume: "mfe2e-adopt", wait: "healthy" });
	const list = tcli(["list"]).out;
	const configNames = tcli(["config", "list", "single"]).out;
	const tdb = "/data/tenants/single/mailflare.sqlite";
	const after = { users: sql("select count(*) n from users", { db: tdb })[0].n, messages: sql("select count(*) n from messages", { db: tdb })[0].n, oidcIdentities: sql("select count(*) n from oidc_identities", { db: tdb })[0].n };
	const alice2 = await userSession("alice").catch((e) => String(e.message).slice(0, 200));
	const aliceInbox = typeof alice2 === "string" ? null : (await inbox(alice2)).messageTotal;
	const imap = imapLogin(`alice@${DOMAIN}`, key);
	// The Authentik account of alice is normally created by A6; make B16 independent of it.
	await ensureUser({ username: "alice", email: `alice@${DOMAIN}`, name: "Alice", password: secrets().USER_PASSWORD });
	const sso = browser({ op: "login", appHost: HOST, user: "alice", pass: secrets().USER_PASSWORD });
	const subject = `b16 after adopt ${Date.now().toString(36)}`;
	cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", `alice@${DOMAIN}`, "--from", "x@sender.example", "--header", `Subject: ${subject}`, "--body", "after adopt"], { allowFail: true });
	const inbound = await eventually(() => sql(`select count(*) n from messages where subject = '${subject}'`, { db: tdb })[0].n === 1, 30_000, 1000);
	const ok = adopt.status === 0 && after.users === before.users && after.messages === before.messages && aliceInbox === before.aliceInbox && imap.ok && sso.ok && inbound && appHealth() === "healthy";
	record("B16", ok ? "pass" : "fail", { adoptExit: adopt.status, adoptOut: adoptOut.split("\n").slice(-6), list: list.split("\n").slice(0, 4), configNames: configNames.split("\n").slice(0, 40).join(" "), before, after, aliceInbox, imapWithPreAdoptAppPassword: imap.ok, ssoAfterAdopt: { ok: sso.ok, alert: sso.alert, ssoError: sso.ssoError }, inboundAfterAdopt: inbound, health: appHealth() });
	// Back to the single install for later A runs.
	await startApp({ env: singleEnv(), volume: "mfe2e-single", wait: "http" });
	assert.equal(adopt.status, 0, adoptOut);
	assert.ok(ok, "adopted install keeps users, mail, app passwords, SSO and inbound");
});

test("B18 tenant lifecycle: setup link once, suspend, activate, delete", { timeout: 1_200_000 }, async () => {
	await startApp({ env: tenancyEnv(), volume: "mfe2e-tenancy", wait: "healthy" });
	const G = { id: "gamma", host: "gamma.e2e.test", domain: "gamma.test" }; // host under the run certificate's *.e2e.test
	if (/gamma/.test(tcli(["list"]).out)) { tcli(["suspend", "gamma"], { allowFail: true }); tcli(["delete", "gamma", "--confirm", "gamma", "--purge"], { allowFail: true }); }
	const created = tcli(["create", G.id, "--host", G.host, "--domain", G.domain]);
	const link1 = created.out.match(/https?:\/\/\S*__mailflare_setup=[A-Za-z0-9_-]+/)?.[0];
	tcli(["config", "set", G.id, `APP_URL=https://${G.host}`, "SMTP_URL=smtp://mailpit:1025", `INBOUND_WEBHOOK_SECRET=${secrets().WEBHOOK_SECRET}-gamma`, "MAILFLARE_LICENSE_PLAN=team"]);
	tcli(["suspend", G.id]);
	tcli(["activate", G.id]);
	await new Promise((r) => setTimeout(r, 5000));
	const out = {};
	// A regenerated link replaces the first one.
	const regen = tcli(["setup-link", G.id, "--host", G.host]);
	const link2 = regen.out.match(/https?:\/\/\S*__mailflare_setup=[A-Za-z0-9_-]+/)?.[0];
	out.hostWithoutLink = (await web({ host: G.host, path: "/api/setup/status" })).status;
	const old = browser({ op: "setup-link", link: link1, register: registerBody(G) });
	out.oldLinkRegister = old.registerStatus ?? old.error ?? null;
	const used = browser({ op: "setup-link", link: link2, register: registerBody(G) });
	out.newLinkRegister = used.registerStatus;
	const again = browser({ op: "setup-link", link: link2, register: { ...registerBody(G), username: "second" } });
	out.reusedLinkRegister = again.registerStatus ?? again.error ?? null;
	const gAdmin = await login(G.host, `admin@${G.domain}`, secrets().ADMIN_PASSWORD);
	const { key } = await appPassword(gAdmin, secrets().ADMIN_PASSWORD, ["imap"], { name: "b18" });
	out.activeImap = imapLogin(`admin@${G.domain}`, key).ok;
	out.activeRcpt = rcptCode(`admin@${G.domain}`);
	// Suspend: HTTP 503, session closed, IMAP refused, inbound deferred (4xx).
	tcli(["suspend", G.id]);
	await new Promise((r) => setTimeout(r, 3000));
	out.suspendedHttp = (await web({ host: G.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${gAdmin.token}` } })).status;
	out.suspendedImap = imapLogin(`admin@${G.domain}`, key).ok;
	out.suspendedRcpt = rcptCode(`admin@${G.domain}`);
	// Activate: back, with the same data.
	tcli(["activate", G.id]);
	await new Promise((r) => setTimeout(r, 6000));
	out.reactivatedSessionStatus = (await web({ host: G.host, path: "/api/auth/me", headers: { Cookie: `ep_session=${gAdmin.token}` } })).status;
	out.reactivatedImap = imapLogin(`admin@${G.domain}`, key).ok;
	const deleteActive = tcli(["delete", G.id, "--confirm", G.id], { allowFail: true });
	out.deleteWhileActiveRefused = deleteActive.status !== 0;
	// Delete (data moved to deleted/): host unknown, domain refused, data kept aside.
	tcli(["suspend", G.id]);
	const del = tcli(["delete", G.id, "--confirm", G.id]);
	out.deleteOut = del.out.trim().split("\n").slice(-1)[0];
	out.deletedHttp = (await web({ host: G.host, path: "/" })).status;
	out.deletedRcpt = rcptCode(`admin@${G.domain}`);
	out.dataKeptInDeleted = /gamma-/.test(ax(["sh", "-c", "ls /data/deleted"], { allowFail: true }).stdout);
	out.othersHealthy = appHealth();
	out.alphaStillServes = (await web({ host: TENANTS.alpha.host, path: "/api/setup/status" })).status;
	const ok = out.hostWithoutLink >= 400 && out.oldLinkRegister !== 200 && out.newLinkRegister === 200 && out.reusedLinkRegister !== 200
		&& out.activeImap && out.activeRcpt === 250 && out.suspendedHttp === 503 && !out.suspendedImap && out.suspendedRcpt >= 400 && out.suspendedRcpt < 500
		&& out.reactivatedImap && out.deleteWhileActiveRefused && out.deletedHttp === 404 && out.deletedRcpt >= 500 && out.dataKeptInDeleted && out.alphaStillServes === 200;
	record("B18", ok ? "pass" : "fail", out);
	assert.ok(ok, JSON.stringify(out));
});

test("B17 move tenant beta out to its own single-tenant server", { timeout: 1_200_000 }, async () => {
	await startApp({ env: tenancyEnv(), volume: "mfe2e-tenancy", wait: "healthy" });
	const B = TENANTS.beta;
	const subject = `b17 before move ${Date.now().toString(36)}`;
	cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", `admin@${B.domain}`, "--from", "x@sender.example", "--header", `Subject: ${subject}`, "--body", "moves with the tenant"], { allowFail: true });
	const bAdmin = await tenantAdmin("beta");
	const { key } = await appPassword(bAdmin, secrets().ADMIN_PASSWORD, ["imap"], { name: "b17 before move" });
	const beforeInbox = await eventually(async () => { const i = await inbox(bAdmin); return i.messages.some((m) => m.subject === subject) ? i : null; }, 30_000, 1000);
	// Export the settings (owner-only file), suspend, stop, copy the tenant's directory to a new volume.
	ax(["sh", "-c", "rm -f /data/beta-export.env"], { allowFail: true });
	const exp = tcli(["config", "export", "beta", "--out", "/data/beta-export.env"]);
	const mode = ax(["stat", "-c", "%a %U", "/data/beta-export.env"]).stdout.trim();
	const exported = ax(["cat", "/data/beta-export.env"]).stdout;
	const printedSecret = /SECRET=|TOKEN=/.test(exp.out) && exp.out.includes(`${secrets().WEBHOOK_SECRET}-beta`);
	tcli(["suspend", "beta"]);
	compose(["stop", "app"]);
	docker(["volume", "rm", "-f", "mfe2e-beta-out"], { allowFail: true });
	docker(["volume", "create", "--label", "mfe2e=1", "mfe2e-beta-out"]);
	docker(["run", "--rm", "--label", "mfe2e=1", "-v", "mfe2e-tenancy:/from:ro", "-v", "mfe2e-beta-out:/to", "mfe2e-clients:local", "sh", "-c", "cp -a /from/tenants/beta/. /to/ && rm -f /from/beta-export.env 2>/dev/null; ls /to"]);
	// Single-tenant server: the exported settings plus the host's infrastructure settings (certs, listeners).
	const vars = Object.fromEntries(exported.split("\n").filter((l) => /^[A-Z0-9_]+=/.test(l)).map((l) => { const i = l.indexOf("="); let v = l.slice(i + 1); if (/^".*"$/.test(v) || /^'.*'$/.test(v)) v = v.slice(1, -1); return [l.slice(0, i), v]; }));
	const infra = { ...tenancyEnv() };
	delete infra.MAILFLARE_TENANCY;
	delete infra.MAILFLARE_TENANCY_KEY;
	await startApp({ env: { ...infra, ...vars }, volume: "mfe2e-beta-out", wait: "http" });
	const moved = await tenantAdmin("beta").catch((e) => String(e.message).slice(0, 200));
	const afterInbox = typeof moved === "string" ? null : await inbox(moved);
	const imap = imapLogin(`admin@${B.domain}`, key);
	const after = `b17 after move ${Date.now().toString(36)}`;
	cx(["swaks", "--server", "mx.e2e.test", "--port", "25", "--to", `admin@${B.domain}`, "--from", "x@sender.example", "--header", `Subject: ${after}`, "--body", "on the new server"], { allowFail: true });
	const inboundAfter = typeof moved === "string" ? false : await eventually(async () => (await inbox(moved)).messages.some((m) => m.subject === after), 30_000, 1000);
	const out = {
		exportOut: exp.out.trim().split("\n"), fileMode: mode, exportedNames: Object.keys(vars), secretPrintedToStdout: printedSecret,
		loginOnNewServer: typeof moved === "string" ? moved : "ok", messageTotalBefore: beforeInbox?.messageTotal, messageTotalAfter: afterInbox?.messageTotal,
		oldMailPresent: afterInbox?.messages.some((m) => m.subject === subject) ?? false, imapWithOldAppPassword: imap.ok, inboundAfterMove: !!inboundAfter,
	};
	const ok = mode.startsWith("600") && !printedSecret && out.loginOnNewServer === "ok" && out.oldMailPresent && out.messageTotalAfter === out.messageTotalBefore && imap.ok && out.inboundAfterMove;
	record("B17", ok ? "pass" : "fail", out);
	// Leave the tenancy world serving again (beta stays suspended there).
	await startApp({ env: tenancyEnv(), volume: "mfe2e-tenancy", wait: "healthy" });
	assert.ok(ok, JSON.stringify(out));
});
