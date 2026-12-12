import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { parse } from "node:url";
import next from "next";
import { WebSocketServer } from "ws";
import { getUserAndSessionId } from "@/lib/auth/session";
import { getSessionTokenFromRequest } from "@/lib/realtime/utils";
import { processInboundMessage } from "@/lib/email/inbound";
import { deadLetterInboundMail } from "@/lib/email/dead-letter";
import { processAgentDraftJob } from "@/lib/agent/jobs/utils";
import { processOutboundQueue, type OutboundQueueMessage } from "@/lib/email/send";
import { processWebhookRetry, type WebhookRetryMessage } from "@/lib/email/webhooks";
import { processImportJob } from "@/lib/import/jobs";
import { handleDavRequest, isDavPath } from "@/lib/dav/handler";
import { guardMtaStsHost, hostnameOf, isMtaStsHost } from "@/lib/deliverability/mta-sts";
import { applyPendingMigrations } from "@/lib/migrations/service";
import { isImportJobMessage, isInboundQueueMessage, isWebhookRetryMessage } from "../worker-utils";
import { readImapConfig, readSubmissionConfig } from "@/lib/imap/config";
import { ImapServer } from "./imap/server";
import { SubmissionServer } from "./submission";
import { createNodeRuntime } from "./runtime/env";
import { resolveMaxHeaderSize } from "./runtime/http-options";
import { isRealtimeOriginAllowed } from "./runtime/realtime-origin";
import { serveFetch } from "./runtime/fetch-adapter";
import { installPublicFetch } from "./runtime/public-fetch";
import { applyMigrations } from "./runtime/migrate";
import { startScheduler } from "./runtime/scheduler";
import { createShutdown, drainMsFrom } from "./runtime/shutdown";
import { startSmtpListener } from "./runtime/smtp";
import { readCertificate, watchCertificate } from "./runtime/tls-files";
import type { NodeRuntime } from "./runtime/types";
import { startTenancy, tenancyRequested } from "./tenancy";
import { runWithTenant } from "./tenancy/context";
import { noTenantEnv } from "./tenancy/mail-scope";

/** The job consumers of one runtime: the single one, or each tenant's in tenancy mode (where they run in its context). */
function attachConsumers(runtime: NodeRuntime) {
	const { env } = runtime;
	runtime.inboundQueue.setConsumer(async (body) => {
		if (isInboundQueueMessage(body)) await processInboundMessage(env, body);
	}, {
		// As on Workers (settleInboundFailure): the raw sweeper deletes unreferenced inbound/ mail after a day, so
		// a job that runs out of retries keeps a copy under dead/ for whoever requeues or restores it.
		onExhausted: async (body, error) => {
			if (!isInboundQueueMessage(body)) return;
			const key = await deadLetterInboundMail(env, body, error);
			console.error(key ? "Inbound mail dead-lettered" : "Inbound mail to dead-letter is missing from storage", { rawR2Key: body.rawR2Key, deadKey: key, recipient: body.to });
		},
	});
	runtime.outboundQueue.setConsumer(async (body) => {
		if (isWebhookRetryMessage(body)) await processWebhookRetry(env, body as WebhookRetryMessage);
		else if (isImportJobMessage(body)) await processImportJob(env, body);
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
			imapNotifier: readImapConfig(process.env).enabled ? {} : null,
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
			? await applyMigrations(runtime.database, migrationsDir)
			: (await applyPendingMigrations(env.DB)).applied;
		if (migrated.length) console.log(`Applied ${migrated.length} migration(s): ${migrated.join(", ")}`);

		attachConsumers(runtime);
	}

	const app = next({ dev, dir: process.cwd(), hostname: host, port });
	const handle = app.getRequestHandler();
	await app.prepare();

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

	const wss = new WebSocketServer({ noServer: true });
	const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer, env: CloudflareEnv, realtime: NodeRuntime["realtime"]) => {
		const { pathname } = parse(request.url ?? "/");
		if (pathname !== "/api/realtime") {
			// Next's own dev-mode HMR socket, or anything else, is not ours.
			if (dev) app.getUpgradeHandler()(request, socket, head);
			else socket.destroy();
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
	const certificateFiles = process.env.SMTP_TLS_KEY && process.env.SMTP_TLS_CERT ? { keyPath: process.env.SMTP_TLS_KEY, certPath: process.env.SMTP_TLS_CERT } : null;
	const smtpServer = smtpPort > 0
		? startSmtpListener(env, runtime?.mailer ?? null, {
			port: smtpPort,
			host: process.env.SMTP_INBOUND_HOST,
			maxSize: Number(process.env.SMTP_MAX_SIZE ?? 36 * 1024 * 1024),
			hostname: process.env.MAIL_HOSTNAME,
			tls: certificateFiles,
			tenantFor: tenancy?.inboundTenantFor,
		})
		: null;

	// IMAP (Docker/Node only, off unless IMAP_ENABLED=1). It shares the certificate with inbound SMTP.
	const imapConfig = readImapConfig(process.env);
	let imapServer: ImapServer | null = null;
	if (imapConfig.enabled) {
		const ports = { tls: imapConfig.port > 0 ? imapConfig.port : null, starttls: imapConfig.starttlsPort > 0 ? imapConfig.starttlsPort : null };
		if (ports.tls === null && ports.starttls === null) console.warn("IMAP_ENABLED=1 but IMAP_PORT and IMAP_STARTTLS_PORT are both 0; IMAP is not started");
		else if (!certificateFiles && !imapConfig.allowPlaintext) console.error("IMAP_ENABLED=1 needs SMTP_TLS_KEY and SMTP_TLS_CERT; IMAP is not started");
		else {
			try {
				imapServer = new ImapServer({
					env,
					hostname: imapConfig.hostname ?? "localhost",
					tlsPort: ports.tls,
					starttlsPort: ports.starttls,
					host: imapConfig.host,
					certificate: certificateFiles ? readCertificate(certificateFiles) : null,
					allowPlaintext: imapConfig.allowPlaintext,
					maxConnections: imapConfig.maxConnections,
					maxPerIp: imapConfig.maxPerIp,
					maxMessageSize: imapConfig.maxMessageSize,
					realtime: runtime?.realtime,
					tenantFor: tenancy?.mailTenantFor,
				});
				const bound = await imapServer.start();
				console.log(`IMAP listening on ${imapConfig.host ?? "all interfaces"}, port ${[bound.tlsPort, bound.starttlsPort].filter((value) => value !== null).join(", ")}`);
			} catch (error) {
				console.error("IMAP failed to start", error);
				imapServer = null;
			}
		}
	}

	// SMTP submission for mail apps (Docker/Node only, off unless SUBMISSION_ENABLED=1); same certificate again.
	const submissionConfig = readSubmissionConfig(process.env);
	let submissionServer: SubmissionServer | null = null;
	if (submissionConfig.enabled) {
		const ports = { starttls: submissionConfig.port > 0 ? submissionConfig.port : null, tls: submissionConfig.tlsPort > 0 ? submissionConfig.tlsPort : null };
		if (ports.starttls === null && ports.tls === null) console.warn("SUBMISSION_ENABLED=1 but SUBMISSION_PORT and SUBMISSIONS_PORT are both 0; SMTP submission is not started");
		else if (!certificateFiles && !submissionConfig.allowPlaintext) console.error("SUBMISSION_ENABLED=1 needs SMTP_TLS_KEY and SMTP_TLS_CERT; SMTP submission is not started");
		else {
			try {
				submissionServer = new SubmissionServer({
					env,
					hostname: submissionConfig.hostname ?? "localhost",
					tlsPort: ports.tls,
					starttlsPort: ports.starttls,
					host: submissionConfig.host,
					certificate: certificateFiles ? readCertificate(certificateFiles) : null,
					allowPlaintext: submissionConfig.allowPlaintext,
					maxPerIp: submissionConfig.maxPerIp,
					maxPerHour: submissionConfig.maxPerHour,
					maxRecipientsPerHour: submissionConfig.maxRecipientsPerHour,
					maxSize: submissionConfig.maxSize,
					tenantFor: tenancy?.mailTenantFor,
				});
				const bound = await submissionServer.start();
				console.log(`SMTP submission listening on ${submissionConfig.host ?? "all interfaces"}, port ${[bound.starttlsPort, bound.tlsPort].filter((value) => value !== null).join(", ")}`);
			} catch (error) {
				console.error("SMTP submission failed to start", error);
				submissionServer = null;
			}
		}
	}
	// Renewed certificates (certbot, Caddy) apply without a restart: checked every 10 minutes.
	const stopCertificateWatch = certificateFiles && (imapServer || smtpServer || submissionServer)
		? watchCertificate(certificateFiles, 10 * 60_000, (material) => {
			imapServer?.reloadCertificate(material);
			submissionServer?.reloadCertificate(material);
			smtpServer?.updateSecureContext({ key: material.key, cert: material.cert });
		})
		: () => {};
	// In tenancy mode each tenant's scheduler was started with its runtime.
	const stopScheduler = runtime ? startScheduler(env) : () => {};

	// Fork (drain, docs/outbound-delivery.md): stop starting work, wait up to OUTBOUND_DRAIN_SECONDS for the queues and the
	// claimed sends (the listeners and the HTTP server keep their 8 s), exit.
	const shutdown = createShutdown({
		drainMs: drainMsFrom(process.env.OUTBOUND_DRAIN_SECONDS),
		exit: (code) => process.exit(code),
		stop: () => {
			stopScheduler();
			stopCertificateWatch();
			// Mail apps: both listeners stop accepting at once, and open sessions get a moment to finish (IMAP up to 4 s,
			// submission up to 2 s) before they are closed. A message submitted meanwhile is still queued: queue.send
			// persists after stop() and the job runs at the next boot.
			const listeners = Promise.allSettled([imapServer?.stop(), submissionServer?.stop()]);
			// The queues stop starting jobs and wait for the running ones; pending ones stay in queue.sqlite for the next
			// boot. Once the outbound queue is stopped no send claims a job (it stays queued for the next boot), and a send
			// already claimed, in a job or in a request, is waited for. With tenancy, each tenant's queues and scheduler
			// are stopped the same way. What is still running at the drain time is cut off: a queue job runs again at the
			// next boot, and a claimed send is settled by its lease and the delivery sweep.
			const drained = runtime
				? Promise.allSettled([runtime.inboundQueue.stop(), runtime.outboundQueue.stop(), runtime.agentQueue.stop()])
				: Promise.allSettled([tenancy!.stop()]);
			const closed = new Promise<void>((resolve) => server.close(() => resolve()));
			return { draining: [drained], closing: [listeners, closed] };
		},
	});
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

main().catch((error) => {
	console.error("Mailflare failed to start", error);
	process.exit(1);
});
