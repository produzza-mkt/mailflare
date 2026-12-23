import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hasAdminAccount } from "@/lib/auth/setup";
import { runWithTenant } from "./context";
import type { TenantManager, TenantRuntime } from "./manager";
import { SETUP_PARAM_NAME, SETUP_PATH } from "./registry";

/**
 * HTTP entry in tenancy mode. The tenant comes from the Host header and from nothing else: the Host a trusted reverse
 * proxy passes on (proxies keep it by default) is the host the browser used. `X-Forwarded-Host` is overwritten with
 * that same host, so code that reads it (the MCP endpoint's host check, Next's own URL building) sees the host that
 * picked the tenant, never one a client made up. An unknown host gets a bare 404 that says nothing about tenants.
 */
export const HEALTH_PATH = "/_mailflare/health";
const SETUP_COOKIE = SETUP_PARAM_NAME;

export function isLoopbackAddress(address: string | undefined): boolean {
	if (!address) return false;
	return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function plain(response: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
	response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...headers });
	response.end(body);
}

const notFound = (response: ServerResponse) => plain(response, 404, "Not found");

/**
 * rc2 B4: the setup link is `https://<host>/_mailflare/setup#__mailflare_setup=<token>`. The fragment never reaches
 * the server or a proxy's access log; this static page reads it, drops it from the address bar and posts it back.
 * The page is the same on every host, known or not, so it says nothing about tenants.
 */
const SETUP_SCRIPT = `(function(){var m=/(?:^#|&)${SETUP_PARAM_NAME}=([A-Za-z0-9_-]+)/.exec(location.hash);history.replaceState(null,"",location.pathname);if(!m){document.body.textContent="Not found";return;}var f=document.getElementById("f");f.elements.token.value=m[1];f.submit();})();`;
const SETUP_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Setup</title></head><body><form id="f" method="post" action="${SETUP_PATH}"><input type="hidden" name="token"></form><noscript>Setup needs JavaScript.</noscript><script>${SETUP_SCRIPT}</script></body></html>`;
const SETUP_PAGE_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Content-Security-Policy": `default-src 'none'; script-src 'sha256-${createHash("sha256").update(SETUP_SCRIPT).digest("base64")}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`,
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};
/** A posted setup form is a few dozen bytes; anything much larger is not one. */
const SETUP_BODY_LIMIT = 2048;
/** The setup cookie never outlives the link, and never a day. */
const SETUP_COOKIE_MAX_SECONDS = 86_400;

function readSmallBody(request: IncomingMessage, limit: number): Promise<string | null> {
	return new Promise((resolve) => {
		const chunks: Buffer[] = [];
		let size = 0;
		let done = false;
		const finish = (value: string | null) => {
			if (done) return;
			done = true;
			resolve(value);
		};
		request.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > limit) {
				finish(null);
				request.resume();
				return;
			}
			chunks.push(chunk);
		});
		request.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
		request.on("error", () => finish(null));
	});
}

function cookieValue(header: string | undefined, name: string): string | null {
	for (const part of (header ?? "").split(";")) {
		const index = part.indexOf("=");
		if (index > 0 && part.slice(0, index).trim() === name) return decodeURIComponent(part.slice(index + 1).trim());
	}
	return null;
}

export type TenantHttpOptions = {
	manager: TenantManager;
	trustProxy: boolean;
};

/** Answers health checks, refuses unknown or suspended hosts, gates a tenant's first-run setup, then runs `serve` as the tenant. */
export function createTenantHttpHandler(options: TenantHttpOptions) {
	const { manager } = options;
	// Pending setups are checked against the tenant's database at most this often. Kept per runtime, not per id, so a
	// tenant created again with a deleted tenant's id starts fresh (rc2 B9).
	const adminChecks = new WeakMap<TenantRuntime, number>();

	async function setupStillPending(opened: TenantRuntime): Promise<boolean> {
		const last = adminChecks.get(opened) ?? 0;
		if (Date.now() - last < 2000) return true;
		adminChecks.set(opened, Date.now());
		const done = await runWithTenant(opened.scope, () => hasAdminAccount(opened.runtime.env));
		if (done) {
			manager.registry.finishSetup(opened.id);
			adminChecks.delete(opened);
		}
		return !done;
	}

	/** Takes the posted setup token: a valid one sets the setup cookie and redirects to /setup; anything else is a 404. */
	async function acceptSetupPost(request: IncomingMessage, response: ServerResponse, id: string): Promise<void> {
		const body = await readSmallBody(request, SETUP_BODY_LIMIT);
		const offered = body === null ? null : new URLSearchParams(body).get("token");
		if (!offered || !manager.registry.checkSetupToken(id, offered)) return notFound(response);
		const expiresAt = manager.registry.setupExpiresAt(id);
		const maxAge = Math.max(0, Math.min(SETUP_COOKIE_MAX_SECONDS, expiresAt === null ? SETUP_COOKIE_MAX_SECONDS : Math.floor((expiresAt - Date.now()) / 1000)));
		const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").split(",").at(-1)?.trim().toLowerCase();
		const secure = (request.socket as { encrypted?: boolean }).encrypted || (options.trustProxy && forwardedProto === "https");
		response.writeHead(303, {
			Location: "/setup",
			"Cache-Control": "no-store",
			"Set-Cookie": `${SETUP_COOKIE}=${encodeURIComponent(offered)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? "; Secure" : ""}`,
		});
		response.end();
	}

	/** False when the request was answered here (refused). rc2 B4: a token in the query string is refused, valid or not. */
	function passSetupGate(request: IncomingMessage, response: ServerResponse, id: string, url: URL): boolean {
		if (url.searchParams.has(SETUP_PARAM_NAME)) {
			notFound(response);
			return false;
		}
		const cookie = cookieValue(request.headers.cookie, SETUP_COOKIE);
		if (cookie && manager.registry.checkSetupToken(id, cookie)) return true;
		notFound(response);
		return false;
	}

	return async function handleTenantRequest(request: IncomingMessage, response: ServerResponse, serve: (opened: TenantRuntime) => void): Promise<void> {
		try {
			const target = request.url ?? "/";
			// Absolute-form targets (`GET http://other/ HTTP/1.1`) would let the request line name a host the Host header does not.
			if (!target.startsWith("/")) return plain(response, 400, "Bad request");
			const path = target.split("?")[0];
			if (path === SETUP_PATH && (request.method === "GET" || request.method === "HEAD")) {
				// Static, before any host lookup: answers alike for every host. A query string here is refused like anywhere.
				if (target.includes("?")) return notFound(response);
				response.writeHead(200, { ...SETUP_PAGE_HEADERS, "Cache-Control": "no-store" });
				response.end(request.method === "HEAD" ? undefined : SETUP_PAGE);
				return;
			}
			const resolved = manager.resolveHost(request.headers.host);
			const loopback = isLoopbackAddress(request.socket.remoteAddress);
			// The container health check: no tenant, no tenant state. /api/setup/status on loopback by IP keeps the image's
			// HEALTHCHECK working unchanged; a registered host on loopback still reaches its tenant.
			if (loopback && (path === HEALTH_PATH || (path === "/api/setup/status" && resolved.kind === "unknown"))) {
				return plain(response, 200, JSON.stringify({ status: "ok" }), { "Content-Type": "application/json" });
			}
			if (resolved.kind === "unknown") return notFound(response);
			// Next's image optimizer keeps its results on disk keyed by URL and width, not by host: one tenant's output
			// would be served to every other. The app renders no next/image, and the Node build turns the optimizer off
			// (next.config.ts); this keeps it off for tenants even if that setting changes.
			if (path.toLowerCase().startsWith("/_next/image")) return notFound(response);
			if (resolved.kind === "suspended") return plain(response, 503, "Service unavailable", { "Retry-After": "3600" });
			let opened: TenantRuntime;
			try {
				opened = await manager.open(resolved.id);
			} catch {
				return plain(response, 503, "Service unavailable", { "Retry-After": "60" });
			}
			const pending = resolved.setupPending && (await setupStillPending(opened));
			if (path === SETUP_PATH) {
				// The setup form's target; never passed on to the app, and a 404 once setup is done.
				if (pending && request.method === "POST") return await acceptSetupPost(request, response, resolved.id);
				return notFound(response);
			}
			if (pending && !passSetupGate(request, response, resolved.id, new URL(target, "http://localhost"))) return;
			request.headers["x-forwarded-host"] = request.headers.host;
			// A long-lived response (a JMAP event stream) ends with the tenant's runtime: suspension closes it.
			const off = opened.onClose(() => {
				if (!response.writableEnded) response.destroy();
			});
			response.once("close", off);
			runWithTenant(opened.scope, () => serve(opened));
		} catch (error) {
			console.error("Tenant request failed", error);
			if (!response.headersSent) plain(response, 500, "Internal error");
			else response.end();
		}
	};
}
