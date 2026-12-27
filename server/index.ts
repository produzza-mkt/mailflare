import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import { getUserAndSessionId } from "@/lib/auth/session";
import { getSessionTokenFromRequest } from "@/lib/realtime/utils";
import { deadLetterInboundMail } from "@/lib/email/dead-letter";
import { processInboundMessage } from "@/lib/email/inbound";
import { processAgentDraftJob } from "@/lib/agent/jobs/utils";
import { processOutboundQueue, type OutboundQueueMessage } from "@/lib/email/send";
import { processWebhookRetry, type WebhookRetryMessage } from "@/lib/email/webhooks";
import { processImportJob } from "@/lib/import/jobs";
import { handleDavRequest, isDavPath } from "@/lib/dav/handler";
import { guardMtaStsHost, hostnameOf, isMtaStsHost } from "@/lib/deliverability/mta-sts";
import { applyPendingMigrations } from "@/lib/migrations/service";
import { processPluginJob } from "@/lib/plugins/host";
import { applyPluginMigrations } from "@/lib/plugins/migrations";
import { isImportJobMessage, isInboundQueueMessage, isPluginJobMessage, isWebhookRetryMessage } from "../worker-utils";
import { createNodeRuntime } from "./runtime/env";
import { KEEP_ALIVE_TIMEOUT_MS, resolveMaxHeaderSize } from "./runtime/http-options";
import { isRealtimeOriginAllowed } from "./runtime/realtime-origin";
import { serveFetch } from "./runtime/fetch-adapter";
import { installPublicFetch } from "./runtime/public-fetch";
import { applyMigrations } from "./runtime/migrate";
import { startPluginListeners } from "./runtime/plugin-listeners";
import { startScheduler } from "./runtime/scheduler";
import { startSmtpListener } from "./runtime/smtp";
import type { NodeRuntime } from "./runtime/types";
import { startTenancy, tenancyRequested } from "./tenancy";
import { dropTenantVariables } from "./tenancy/env-vars";
import { runWithTenant } from "./tenancy/context";
import { noTenantEnv } from "./tenancy/mail-scope";

/** The job consumers of one runtime: the single one, or each tenant's in tenancy mode (where they run in its context). */
function attachConsumers(runtime: NodeRuntime) {
	const { env } = runtime;
	runtime.inboundQueue.setConsumer(async (body) => {
		if (isInboundQueueMessage(body)) await processInboundMessage(env, body);
	}, {
		// Out of retries: the raw mail is copied to dead/, where the sweeper of unreferenced mail does not reach.
		onExhausted: async (body, error) => {
			if (!isInboundQueueMessage(body)) return;
			const deadKey = await deadLetterInboundMail(env, body, error);
			console.error("Inbound mail set aside after its last retry", { rawR2Key: body.rawR2Key, deadKey });
		},
	});
	runtime.outboundQueue.setConsumer(async (body) => {
		if (isWebhookRetryMessage(body)) await processWebhookRetry(env, body as WebhookRetryMessage);
		else if (isImportJobMessage(body)) await processImportJob(env, body);
		else if (isPluginJobMessage(body)) await processPluginJob(env, body);
		else await processOutboundQueue(env, body as OutboundQueueMessage);
	});
	runtime.agentQueue.setConsumer(async (body) => {
		if (typeof body === "object" && body !== null && (body as { kind?: unknown }).kind === "agent.draft" && typeof (body as { jobId?: unknown }).jobId === "string") await processAgentDraftJob(env, (body as { jobId: string }).jobId);
	});
}

/**
 * The self-hosted entrypoint: one Node process serving the Next app, the
 * realtime WebSocket, the SMTP listener, the job queues and the backup
 * schedule, the same jobs worker.ts spreads across Cloudflare products.
 */
async function main() {
	const port = Number(process.env.PORT ?? 3000);
	const host = process.env.HOST ?? "0.0.0.0";
	const dev = process.env.NODE_ENV !== "production";
	installPublicFetch();
	const migrationsDir = resolve(process.env.MIGRATIONS_DIR ?? join(process.cwd(), "drizzle", "migrations"));
	// Set TRUST_PROXY=1 when a reverse proxy terminates in front of this
	// process; the client IP it appended to x-forwarded-for is then trusted.
	// Direct exposure must leave it unset so only the socket IP is trusted.
	const trustProxy = ["1", "true", "yes"].includes((process.env.TRUST_PROXY ?? "").toLowerCase());

	// Multi-tenancy (MAILFLARE_TENANCY=1, docs/multi-tenancy.md): a runtime per tenant, each started the way the
	// single runtime is started below, and every entry point routed to its tenant. Off, none of it runs.
	const tenancy = tenancyRequested()
		? await startTenancy({
			migrationsDir,
			trustProxy,
			start: (tenantRuntime) => {
				attachConsumers(tenantRuntime);
				return startScheduler(tenantRuntime.env);
			},
		})
		: null;
	const runtime = tenancy ? null : createNodeRuntime();
	// In tenancy mode the listeners hold an env that throws until a session has been routed to its tenant.
	const env = runtime ? runtime.env : noTenantEnv();
	if (runtime) {
		globalThis.__mailflareNodeEnv = env;

		const migrated = runtime.database
			? [
				...(await applyMigrations(runtime.database, migrationsDir)),
				...(await applyPluginMigrations(env.DB, "sqlite")),
			]
			: (await applyPendingMigrations(env.DB)).applied;
		if (migrated.length) console.log(`Applied ${migrated.length} migration(s): ${migrated.join(", ")}`);

		attachConsumers(runtime);
	}

	// On its first request Next adds an "upgrade" listener to the server it runs in, and closes any socket whose path
	// matches a route. The catch-all src/app/api/[...path] matches /api/realtime, so that listener would close every
	// realtime socket. It gets a server that never listens; the listener below passes on the sockets that are Next's own.
	const nextUpgrades = createServer();
	const app = next({ dev, dir: process.cwd(), hostname: host, port, httpServer: nextUpgrades });
	const handle = app.getRequestHandler();
	await app.prepare();
	// Next loads .env files while it prepares: what they set for one install must not reach every tenant.
	if (tenancy) dropTenantVariables(process.env);

	const serve = (request: IncomingMessage, response: ServerResponse, env: CloudflareEnv) => {
		// An mta-sts.<domain> host serves the policy file and nothing else of the app.
		const blocked = guardMtaStsHost({ hostname: hostnameOf(request.headers.host ?? ""), pathname: parse(request.url ?? "/").pathname ?? "/", method: request.method ?? "GET" });
		if (blocked) {
			void blocked.text().then((body) => {
				response.writeHead(blocked.status, Object.fromEntries(blocked.headers));
				response.end(request.method === "HEAD" ? undefined : body);
			});
			return;
		}
		// The only client IP that cannot be forged is the socket's. Next sees
		// re-serialized headers, so stamp the resolved IP into a private header
		// after removing every client-supplied forwarding header — otherwise a
		// direct attacker could rotate them to dodge the login rate limiter.
		const forwarded = request.headers["x-forwarded-for"];
		const hops = (Array.isArray(forwarded) ? forwarded.at(-1) : forwarded)
			?.split(",")
			.map((hop) => hop.trim())
			.filter(Boolean) ?? [];
		const clientIp = (trustProxy ? hops.at(-1) : undefined) ?? request.socket.remoteAddress;
		delete request.headers["cf-connecting-ip"];
		delete request.headers["x-forwarded-for"];
		delete request.headers["x-mailflare-client-ip"];
		if (clientIp) request.headers["x-mailflare-client-ip"] = clientIp;
		const parsedUrl = parse(request.url ?? "/", true);
		// CalDAV/CardDAV: PROPFIND and REPORT cannot be Next route handlers, so they are served before Next.
		if (isDavPath(parsedUrl.pathname ?? "")) return void serveFetch(handleDavRequest, request, response, env);
		void handle(request, response, parsedUrl);
	};

	const server = createServer({ maxHeaderSize: resolveMaxHeaderSize(process.env.MAX_HTTP_HEADER_SIZE) }, (request, response) => {
		if (tenancy) void tenancy.http(request, response, (opened) => serve(request, response, opened.runtime.env));
		else serve(request, response, env);
	});
	server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;

	const wss = new WebSocketServer({ noServer: true });
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer, env: CloudflareEnv, realtime: NodeRuntime["realtime"]) => {
		const { pathname } = parse(request.url ?? "/");
		if (pathname !== "/api/realtime") {
			// Next's own dev-mode HMR socket, or anything else, is not ours.
			if (!dev || !nextUpgrades.emit("upgrade", request, socket, head)) socket.destroy();
			return;
		}
		if (!isRealtimeOriginAllowed(request.headers, { appUrl: env.APP_URL, trustProxy })) {
			socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
			socket.destroy();
			return;
		}
		const cookie = request.headers.cookie ?? "";
		const token = getSessionTokenFromRequest(new Request("http://localhost/", { headers: { cookie } }));
		void getUserAndSessionId(env, token).then((auth) => {
			if (!auth || auth.user.disabled || auth.user.deletedAt) {
				socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
				socket.destroy();
				return;
			}
			wss.handleUpgrade(request, socket, head, (ws) => realtime.attach(auth.user.id, ws, auth.sessionId));
		}).catch((error) => {
			// A failed session lookup must not leave the socket hanging.
			console.error("Realtime session lookup failed", error);
			socket.write("HTTP/1.1 500 Internal Server Error\r\n\r\n");
			socket.destroy();
		});
	};
	server.on("upgrade", (request, socket, head) => {
		if (isMtaStsHost(hostnameOf(request.headers.host ?? ""))) {
			socket.destroy();
			return;
		}
		if (!tenancy) return upgrade(request, socket, head, env, runtime!.realtime);
		// The realtime socket follows the same routing as a request: its Host picks the tenant, nothing else.
		const resolved = tenancy.manager.resolveHost(request.headers.host);
		if (resolved.kind !== "tenant" || resolved.setupPending || !(request.url ?? "").startsWith("/")) return void socket.destroy();
		void tenancy.manager.open(resolved.id).then(
			(opened) => runWithTenant(opened.scope, () => upgrade(request, socket, head, opened.runtime.env, opened.runtime.realtime)),
			() => socket.destroy(),
		);
	});

	server.listen(port, host, () => {
		console.log(`Mailflare listening on http://${host}:${port} (data in ${runtime ? runtime.dataDir : `${tenancy!.registry.root}, one directory per tenant`})`);
	});

	const smtpPort = Number(process.env.SMTP_INBOUND_PORT ?? 25);
	if (smtpPort > 0) {
		startSmtpListener(env, runtime?.mailer ?? null, {
			port: smtpPort,
			host: process.env.SMTP_INBOUND_HOST,
			maxSize: Number(process.env.SMTP_MAX_SIZE ?? 36 * 1024 * 1024),
			hostname: process.env.MAIL_HOSTNAME,
			tls: process.env.SMTP_TLS_KEY && process.env.SMTP_TLS_CERT ? { keyPath: process.env.SMTP_TLS_KEY, certPath: process.env.SMTP_TLS_CERT } : null,
			tenantFor: tenancy?.inboundTenantFor,
		});
	}
	// In tenancy mode each tenant's scheduler was started with its runtime.
	const stopScheduler = runtime ? startScheduler(env) : () => {};
	const stopPluginListeners = await startPluginListeners(env, tenancy?.mailTenantFor);

	const shutdown = () => {
		stopScheduler();
		// Jobs already running get to finish; the others stay in queue.sqlite for the next start.
		void Promise.allSettled([
			stopPluginListeners(),
			...(runtime ? [runtime.inboundQueue.stop(), runtime.outboundQueue.stop(), runtime.agentQueue.stop()] : [tenancy!.stop()]),
			new Promise((resolve) => server.close(resolve)),
		]).then(() => process.exit(0));
		setTimeout(() => process.exit(0), 8000).unref();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

main().catch((error) => {
	console.error("Mailflare failed to start", error);
	process.exit(1);
});
