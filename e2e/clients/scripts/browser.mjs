// Headless Chromium (playwright-core) driving Mailflare's OIDC flows against Authentik. One JSON argument, one JSON
// result line. Certificates: the run's throwaway CA is trusted by the OS store, Chromium uses its own, so TLS errors
// are ignored for the browser only (the app and Authentik still serve real TLS with the run's CA).
import { chromium } from "playwright-core";

const args = JSON.parse(process.argv[2]);
const out = { op: args.op, steps: [] };
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox"] });
const context = await browser.newContext({ ignoreHTTPSErrors: true });
const page = await context.newPage();
page.setDefaultTimeout(args.timeout ?? 30_000);
const step = (s) => out.steps.push(`${new Date().toISOString().slice(11, 19)} ${s}`);
// Every top-level navigation, without query strings (they carry codes and state), so a failed flow shows where it went.
page.on("framenavigated", (f) => { if (f === page.mainFrame()) { const u = new URL(f.url()); if (u.searchParams.has("sso_error")) out.ssoError = u.searchParams.get("sso_error"); if (u.host !== args.appHost) out.reachedProvider = true; step(`nav ${u.host}${u.pathname}${u.searchParams.has("sso_error") ? ` sso_error=${u.searchParams.get("sso_error")}` : ""}${u.searchParams.has("error") ? ` error=${u.searchParams.get("error")}` : ""}`); } });

/** Walks Authentik's flow pages (identification, password, consent) until the browser is back on `appHost`. */
async function passAuthentik(appHost, user, pass, { deadline = Date.now() + 60_000 } = {}) {
	while (Date.now() < deadline) {
		const url = new URL(page.url());
		if (url.host === appHost) return true;
		const uid = page.locator('input[name="uidField"]');
		const pw = page.locator('input[name="password"]');
		const consent = page.locator('button:has-text("Continue")');
		// Each action is short and may hit an element the flow has just replaced (it re-renders, then navigates):
		// a detached element is not an error, the loop looks again.
		const act = async (fn) => { try { await fn(); return true; } catch { return false; } };
		if (await uid.isVisible().catch(() => false)) {
			await act(async () => {
				await uid.fill(user, { timeout: 5000 });
				if (await pw.isVisible().catch(() => false)) await pw.fill(pass, { timeout: 5000 });
				await uid.press("Enter", { timeout: 5000 });
			});
			step("authentik: identification");
		} else if (await pw.isVisible().catch(() => false)) {
			await act(async () => { await pw.fill(pass, { timeout: 5000 }); await pw.press("Enter", { timeout: 5000 }); });
			step("authentik: password");
			await page.waitForTimeout(1500);
		} else if (await consent.isVisible().catch(() => false)) {
			out.consentPrompt = true;
			await act(() => consent.click({ timeout: 5000 }));
			step("authentik: consent");
		} else {
			const text = await page.locator("body").innerText().catch(() => "");
			if (/denied|not have access|Permission denied|inactive|Invalid/i.test(text)) {
				out.authentikMessage = text.slice(0, 300);
				return false;
			}
		}
		await page.waitForTimeout(700);
	}
	out.authentikTimeout = page.url();
	return false;
}

async function api(method, path, body) {
	return page.evaluate(async ({ method, path, body }) => {
		const res = await fetch(path, { method, headers: body ? { "Content-Type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
		let json = null;
		const text = await res.text();
		try { json = JSON.parse(text); } catch {}
		return { status: res.status, json, text: text.slice(0, 500) };
	}, { method, path, body });
}

async function ssoLogin(appHost, user, pass) {
	await page.goto(`https://${appHost}/login`);
	step(`login page ${page.url()}`);
	const button = page.locator('a:has-text("Sign in with"), button:has-text("Sign in with")').first();
	out.ssoButton = await button.isVisible().catch(() => false);
	out.passwordFormVisible = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
	if (out.ssoButton) await button.click();
	else await page.goto(`https://${appHost}/api/auth/oidc/start`);
	// The click only starts the navigation: wait until the browser has left the app (or came straight back with an error).
	await page.waitForURL((u) => u.host !== appHost || u.searchParams.has("sso_error"), { timeout: args.timeout ?? 30_000 }).catch(() => step("did not leave the app"));
	const back = await passAuthentik(appHost, user, pass);
	await page.waitForLoadState("networkidle").catch(() => {});
	await page.waitForTimeout(1500);
	// rc2 L3: the first provider sign-in of an account that has a password asks for it before binding. The harness
	// accounts use the same password locally and in Authentik (`args.localPass` overrides).
	const linkPassword = page.locator("#sso-link-password");
	if (await linkPassword.isVisible().catch(() => false)) {
		out.linkConfirmation = true;
		step("app: confirm the local password to link");
		await linkPassword.fill(args.localPass ?? pass);
		await linkPassword.press("Enter");
		await page.waitForURL((u) => u.pathname !== "/login", { timeout: args.timeout ?? 30_000 }).catch(() => step("still on /login after the link confirmation"));
		await page.waitForLoadState("networkidle").catch(() => {});
		await page.waitForTimeout(1000);
	}
	out.finalUrl = page.url();
	out.backOnApp = back;
	const me = await api("GET", "/api/auth/me");
	out.me = me.status === 200 ? (me.json?.user?.email ?? me.json?.email ?? me.json) : me;
	const errorText = await page.locator('[role="alert"]').first().innerText().catch(() => null);
	out.alert = errorText;
	return me.status === 200;
}

try {
	if (args.op === "login") {
		out.ok = await ssoLogin(args.appHost, args.user, args.pass);
		if (args.passwordLogin) {
			// Try the password form directly as well (OIDC_DISABLE_PASSWORD_LOGIN check).
			const r = await api("POST", "/api/auth/login", { email: args.passwordLogin.email, password: args.passwordLogin.password });
			out.passwordLoginStatus = r.status;
		}
		const cookies = await context.cookies(`https://${args.appHost}`);
		out.session = cookies.find((c) => c.name === "ep_session")?.value ?? null;
	} else if (args.op === "stepup") {
		// Sign in through SSO, then confirm identity at the provider for `action`, then use the grant.
		out.login = await ssoLogin(args.appHost, args.user, args.pass);
		const avail = await api("GET", `/api/auth/oidc/step-up?action=${args.action}`);
		out.available = avail.json;
		const start = await api("POST", "/api/auth/oidc/step-up", { action: args.action, returnTo: "/settings" });
		out.startStatus = start.status;
		const authUrl = start.json?.authorizationUrl ?? start.json?.url;
		out.promptLogin = authUrl ? new URL(authUrl).searchParams.get("prompt") : null;
		out.maxAge = authUrl ? new URL(authUrl).searchParams.get("max_age") : null;
		if (authUrl) {
			await page.goto(authUrl);
			out.reauthenticated = await passAuthentik(args.appHost, args.user, args.pass);
			await page.waitForTimeout(1500);
			const handover = await api("POST", "/api/auth/oidc/handover", { kind: "step_up", action: args.action });
			out.handoverStatus = handover.status;
			const stepUpToken = handover.json?.stepUpToken;
			if (stepUpToken && args.action === "app_password.create") {
				const mailboxes = (await api("GET", "/api/mailboxes")).json?.mailboxes ?? [];
				const created = await api("POST", "/api/app-passwords", { name: "sso-created", protocols: args.protocols, mailboxIds: mailboxes.map((m) => m.id), stepUpToken });
				out.createStatus = created.status;
				out.key = created.json?.key ?? null;
				out.createError = created.json?.error ?? null;
			} else if (stepUpToken && args.action === "api_key.create") {
				const mailboxes = (await api("GET", "/api/mailboxes")).json?.mailboxes ?? [];
				const created = await api("POST", args.mcp ? "/api/agent/mcp-keys" : "/api/api-keys", { name: "sso-created key", scopes: args.mcp ? ["mcp:read"] : ["read"], mailboxIds: mailboxes.map((m) => m.id), stepUpToken });
				out.createStatus = created.status;
				out.key = created.json?.key ?? null;
				out.createError = created.json?.error ?? null;
			}
		} else {
			out.startBody = start.text;
		}
	} else if (args.op === "setup-link") {
		// Open the one-time tenant setup link, land on /setup, then submit the first-run form's request from the page.
		const res = await page.goto(args.link);
		out.status = res?.status();
		// rc2 B4: the link's page posts the token from its fragment, then the server redirects to /setup.
		await page.waitForURL((u) => u.pathname === "/setup", { timeout: 15_000 }).catch(() => {});
		await page.waitForLoadState("networkidle").catch(() => {});
		out.landed = page.url();
		out.setupFormVisible = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
		const reg = await api("POST", "/api/auth/register", args.register);
		out.registerStatus = reg.status;
		out.registerError = reg.json?.error ?? null;
	} else if (args.op === "logout-authentik") {
		await page.goto(`https://auth.e2e.test/flows/-/default/invalidation/`);
		out.finalUrl = page.url();
	}
} catch (error) {
	out.error = String(error?.message ?? error).slice(0, 800);
	out.url = page.url();
}
await browser.close();
console.log(JSON.stringify(out));
