import assert from "node:assert/strict";
import test from "node:test";
import { loadApp } from "./helpers/real-db.mjs";

// Fork rc2, B2 (docs/relatorios/seguranca-fork-mailflare.md): the POST that dismisses outbound alerts did not call
// hasValidSessionMutationOrigin like the fork's other routes. getCurrentUser already refuses a cross-origin cookie
// mutation (as a 401); the route now says so itself, with the 403 "Invalid origin" the other routes answer.

const { app } = await loadApp("rc2-outbound-origin", `export * as route from "./src/app/api/admin/outbound/route.ts";`, {
	mocks: {
		"next/headers": "export async function cookies(){return {get:(name)=>name==='ep_session'?{value:'tok'}:undefined}}",
		"next/server": "export class NextResponse extends Response { static json(data, init) { return Response.json(data, init); } }",
		"@/lib/cloudflare": "export function getEnv(){return {};}",
		"@/lib/auth/session": "export const SESSION_COOKIE='ep_session'; export async function getUserFromSession(env, token){return token==='tok'||token==='bearer'?{id:'u1',role:'admin',disabled:false}:null}",
		"@/lib/email/outbound-usage": "export async function acknowledgeOutboundAlert(env, id){globalThis.__acked.push(id);return true;} export async function readOutboundUsage(){return {};}",
	},
});
const post = (headers = {}) => app.route.POST(new Request("https://mail.example.com/api/admin/outbound", {
	method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ acknowledge: "alert-1" }),
}));

test("dismissing an alert from another origin is refused with 403 and acknowledges nothing", async () => {
	globalThis.__acked = [];
	for (const headers of [{}, { Origin: "https://evil.example.net" }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
		const response = await post(headers);
		assert.equal(response.status, 403, JSON.stringify(headers));
		assert.deepEqual(await response.json(), { error: "Invalid origin" });
	}
	assert.deepEqual(globalThis.__acked, []);
});

test("the app's own pages and bearer tokens can still dismiss it", async () => {
	globalThis.__acked = [];
	assert.equal((await post({ "Sec-Fetch-Site": "same-origin" })).status, 200);
	assert.equal((await post({ Origin: "https://mail.example.com" })).status, 200);
	assert.equal((await post({ Authorization: "Bearer bearer" })).status, 200);
	assert.deepEqual(globalThis.__acked, ["alert-1", "alert-1", "alert-1"]);
});
