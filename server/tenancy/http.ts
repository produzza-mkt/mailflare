import type { IncomingMessage, ServerResponse } from "node:http";
import { hasAdminAccount } from "@/lib/auth/setup";
import { runWithTenant } from "./context";
import type { TenantManager, TenantRuntime } from "./manager";
import { SETUP_PARAM_NAME } from "./registry";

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
	// Pending setups are checked against the tenant's database at most this often.
	const adminChecks = new Map<string, number>();

	async function setupStillPending(opened: TenantRuntime): Promise<boolean> {
		const last = adminChecks.get(opened.id) ?? 0;
		if (Date.now() - last < 2000) return true;
		adminChecks.set(opened.id, Date.now());
		const done = await runWithTenant(opened.scope, () => hasAdminAccount(opened.runtime.env));
		if (done) {
			manager.registry.finishSetup(opened.id);
			adminChecks.delete(opened.id);
		}
		return !done;
	}

	/** False when the request was answered here (refused, or redirected after presenting the setup token). */
	function passSetupGate(request: IncomingMessage, response: ServerResponse, id: string, url: URL): boolean {
		const offered = url.searchParams.get(SETUP_PARAM_NAME);
		if (offered !== null) {
			if (!manager.registry.checkSetupToken(id, offered)) {
				notFound(response);
				return false;
			}
			const forwardedProto = String(request.headers["x-forwarded-proto"] ?? "").split(",").at(-1)?.trim().toLowerCase();
			const secure = (request.socket as { encrypted?: boolean }).encrypted || (options.trustProxy && forwardedProto === "https");
			response.writeHead(303, {
				Location: "/setup",
				"Cache-Control": "no-store",
				"Set-Cookie": `${SETUP_COOKIE}=${encodeURIComponent(offered)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? "; Secure" : ""}`,
			});
			response.end();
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
			if (resolved.setupPending && (await setupStillPending(opened))) {
				if (!passSetupGate(request, response, resolved.id, new URL(target, "http://localhost"))) return;
			}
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
