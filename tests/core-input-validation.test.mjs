import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

const { app, newDatabase } = await loadApp("core-input-validation", `
	export { PATCH as updateAccount } from "./src/app/api/accounts/[id]/route.ts";
	export { POST as uploadAccountAvatar } from "./src/app/api/accounts/[id]/avatar/route.ts";
	export { PUT as updateBranding } from "./src/app/api/branding/route.ts";
	export { POST as checkDomain } from "./src/app/api/domains/check/route.ts";
	export { POST as createDomain } from "./src/app/api/domains/route.ts";
	export { createSession, getSessionTokenFromRequestHeaders } from "./src/lib/auth/session.ts";
	export { decodeSessionCookie } from "./src/lib/auth/session-cookie-utils.ts";
	export { getSessionTokenFromRequest } from "./src/lib/realtime/utils.ts";
`);

async function setup(t) {
	const { env, sqlite } = await newDatabase(t, `
		INSERT INTO users (id, email, password_hash, name, role, is_primary_admin, created_at) VALUES
			('admin', 'admin@example.com', 'hash', 'Admin', 'admin', 1, 1),
			('member', 'member@example.com', 'hash', 'Member', 'user', 0, 1);
		UPDATE users SET created_by_user_id = 'admin' WHERE id = 'member';
		INSERT INTO license_settings (id, instance_id, plan, state, updated_at) VALUES ('default', 'inst', 'team', 'active', 1);
	`);
	globalThis.__mailflareNodeEnv = env;
	t.after(() => { delete globalThis.__mailflareNodeEnv; });
	const token = await app.createSession(env, "admin");
	const context = { params: Promise.resolve({ id: "member" }) };
	const request = (path, method, body, contentType) => new Request(`http://localhost${path}`, {
		method,
		headers: { authorization: `Bearer ${token}`, ...(contentType ? { "content-type": contentType } : {}) },
		body,
	});
	return { context, request, sqlite };
}

test("domain and account routes return validation errors for unreadable JSON", async (t) => {
	const { context, request, sqlite } = await setup(t);
	const cases = [
		[app.updateAccount, "/api/accounts/member", "PATCH"],
		[app.checkDomain, "/api/domains/check", "POST"],
		[app.createDomain, "/api/domains", "POST"],
	];
	for (const [handler, path, method] of cases) {
		const response = await handler(request(path, method, "{", "application/json"), context);
		assert.equal(response.status, 400, path);
		assert.ok(Array.isArray((await response.json()).error.formErrors), path);
	}
	assert.equal(sqlite.prepare("SELECT name FROM users WHERE id = 'member'").get().name, "Member");
	assert.equal(sqlite.prepare("SELECT COUNT(*) AS count FROM domains").get().count, 0);
});

test("avatar and branding routes reject unreadable forms and preserve the branding entitlement", async (t) => {
	const { context, request, sqlite } = await setup(t);
	const cases = [
		[app.uploadAccountAvatar, "/api/accounts/member/avatar", "POST"],
		[app.updateBranding, "/api/branding", "PUT"],
	];
	for (const [handler, path, method] of cases) {
		const response = await handler(request(path, method, "incomplete", "multipart/form-data; boundary=example"), context);
		assert.equal(response.status, 400, path);
		assert.deepEqual(await response.json(), { error: "Expected multipart form data" });
	}
	assert.equal(sqlite.prepare("SELECT avatar_key FROM users WHERE id = 'member'").get().avatar_key, null);
	sqlite.prepare("DELETE FROM license_settings WHERE id = 'default'").run();
	const form = new FormData();
	form.set("appName", "Example Mail");
	const response = await app.updateBranding(request("/api/branding", "PUT", form));
	assert.equal(response.status, 403);
	assert.match((await response.json()).error, /license is required/);
});

test("HTTP and realtime retain their existing session credential sources", () => {
	const cookieRequest = new Request("http://localhost", { headers: { cookie: "locale=en; ep_session=session%3Dtest" } });
	assert.equal(app.getSessionTokenFromRequestHeaders(cookieRequest), "session=test");
	assert.equal(app.getSessionTokenFromRequest(cookieRequest), "session=test");
	const bearerRequest = new Request(cookieRequest, { headers: { cookie: "ep_session=cookie-token", authorization: "Bearer header-token" } });
	assert.equal(app.getSessionTokenFromRequestHeaders(bearerRequest), "header-token");
	assert.equal(app.getSessionTokenFromRequest(bearerRequest), "cookie-token");
	assert.equal(app.decodeSessionCookie("incomplete%"), undefined);
});
