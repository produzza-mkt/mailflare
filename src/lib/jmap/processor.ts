import { CAPABILITY_CORE, CAPABILITY_MAIL, CAPABILITY_SUBMISSION, LIMITS } from "./constants";
import { JmapError } from "./errors";
import { mailboxChanges, mailboxGet, mailboxQuery, mailboxSet } from "./mailboxes";
import { emailChanges, emailGet, emailImport, emailQuery, emailQueryChanges, emailSet, emailUnsupported, searchSnippetGet, threadChanges, threadGet } from "./emails";
import { emailSubmissionChanges, emailSubmissionGet, emailSubmissionQuery, emailSubmissionSet, identityChanges, identityGet, identitySet } from "./identities";
import { getEmailState } from "./state";
import { isArgumentObject, resolveCreatedIds, resolveReferences, responseMap, validateSetArguments } from "./request-utils";
import type { JmapContext, JmapInvocation, JmapMethodHandler, JmapRequest, JmapResponse } from "./types";

const METHODS: Record<string, JmapMethodHandler> = {
	"Core/echo": async (_ctx, args) => args,
	"Mailbox/get": mailboxGet,
	"Mailbox/query": mailboxQuery,
	"Mailbox/changes": mailboxChanges,
	"Mailbox/queryChanges": async () => ({ type: "cannotCalculateChanges" }),
	"Mailbox/set": mailboxSet,
	"Thread/get": threadGet,
	"Thread/changes": threadChanges,
	"Email/get": emailGet,
	"Email/query": emailQuery,
	"Email/changes": emailChanges,
	"Email/queryChanges": emailQueryChanges,
	"Email/set": emailSet,
	"Email/copy": emailUnsupported("Email/copy"),
	"Email/import": emailImport,
	"Email/parse": emailUnsupported("Email/parse"),
	"SearchSnippet/get": searchSnippetGet,
	"Identity/get": identityGet,
	"Identity/changes": identityChanges,
	"Identity/set": identitySet,
	"EmailSubmission/get": emailSubmissionGet,
	"EmailSubmission/query": emailSubmissionQuery,
	"EmailSubmission/changes": emailSubmissionChanges,
	"EmailSubmission/queryChanges": async () => ({ type: "cannotCalculateChanges" }),
	"EmailSubmission/set": emailSubmissionSet,
};

export const SUPPORTED_CAPABILITIES = new Set([CAPABILITY_CORE, CAPABILITY_MAIL, CAPABILITY_SUBMISSION]);

/** Every IETF JMAP capability lives in this namespace, including optional extensions. */
const JMAP_CAPABILITY_NAMESPACE = "urn:ietf:params:jmap:";

/** Requests slower than this are logged with the shape of each call, so expensive client patterns show up in the Worker logs. */
const SLOW_REQUEST_MS = 200;

/** Calls that cannot change mailboxes or move the state, so later calls may reuse what they looked up. */
const READ_ONLY_METHOD = /\/(get|query|changes|queryChanges)$|^Core\/echo$/;

/** What a call asked for, without ids, filters' values or content. */
function describeCall(name: string, args: Record<string, unknown>, ms: number) {
	const size = (value: unknown) => (Array.isArray(value) ? value.length : value === null || value === undefined ? undefined : typeof value === "object" ? "ref" : value);
	return {
		name,
		ms,
		ids: size(args.ids ?? args["#ids"]),
		properties: Array.isArray(args.properties) ? args.properties.length : undefined,
		bodyProperties: Array.isArray(args.bodyProperties) ? args.bodyProperties.length : undefined,
		fetchBodyValues: args.fetchTextBodyValues || args.fetchHTMLBodyValues || args.fetchAllBodyValues ? true : undefined,
		limit: typeof args.limit === "number" ? args.limit : undefined,
		position: typeof args.position === "number" ? args.position : undefined,
		filter: args.filter && typeof args.filter === "object" ? Object.keys(args.filter as object).join(",") : undefined,
		collapseThreads: args.collapseThreads === true ? true : undefined,
		sinceState: typeof args.sinceState === "string" ? true : undefined,
	};
}

export async function processRequest(ctx: JmapContext, request: JmapRequest): Promise<JmapResponse> {
	const responses: JmapInvocation[] = [];
	ctx.createdIds = Object.assign(responseMap<string>(), ctx.createdIds, request.createdIds ?? {});
	const startedAt = Date.now();
	const calls: ReturnType<typeof describeCall>[] = [];

	for (const [name, rawArgs, callId] of request.methodCalls) {
		const callStartedAt = Date.now();
		const readOnly = READ_ONLY_METHOD.test(name);
		if (!readOnly) ctx.memo = undefined;
		const handler = Object.hasOwn(METHODS, name) ? METHODS[name] : undefined;
		if (!handler) {
			responses.push(["error", { type: "unknownMethod" }, callId]);
			continue;
		}
		try {
			const args = resolveCreatedIds(resolveReferences(rawArgs, responses), ctx.createdIds);
			if (args.accountId !== undefined && args.accountId !== ctx.accountId && name !== "Core/echo") {
				responses.push(["error", { type: "accountNotFound" }, callId]);
				continue;
			}
			if (name.endsWith("/set")) validateSetArguments(args);
			const result = await handler(readOnly ? ctx : { ...ctx, memo: null }, args);
			calls.push(describeCall(name, args, Date.now() - callStartedAt));
			if ("type" in result && typeof result.type === "string" && !("accountId" in result) && !("list" in result)) {
				responses.push(["error", result, callId]);
				continue;
			}
			const { __destroyedEmails, ...clean } = result as Record<string, unknown> & { __destroyedEmails?: string[] };
			responses.push([name, clean, callId]);
			// A successful submission removed the draft: report it the way RFC 8621 §7.5 describes.
			if (name === "EmailSubmission/set" && __destroyedEmails?.length) {
				responses.push(["Email/set", { accountId: ctx.accountId, oldState: clean.oldState, newState: clean.newState, updated: {}, destroyed: __destroyedEmails, created: {} }, callId]);
			}
		} catch (error) {
			if (error instanceof JmapError) {
				responses.push(["error", error.toMethodError(), callId]);
			} else {
				console.error(`JMAP ${name} failed`, error);
			// error.message can embed SQL text with bound parameters; the client
			// only needs the logged detail, not the query.
			responses.push(["error", { type: "serverFail", description: "The method failed on the server" }, callId]);
			}
		}
	}

	if (request.methodCalls.some(([name]) => !READ_ONLY_METHOD.test(name))) ctx.memo = undefined;
	const stateStartedAt = Date.now();
	const state = await sessionState(ctx);
	const totalMs = Date.now() - startedAt;
	if (totalMs >= SLOW_REQUEST_MS) console.log("JMAP slow request", JSON.stringify({ totalMs, stateMs: Date.now() - stateStartedAt, calls }));
	return { methodResponses: responses, createdIds: Object.keys(ctx.createdIds).length ? { ...ctx.createdIds } : undefined, sessionState: state };
}

export async function sessionState(ctx: JmapContext): Promise<string> {
	return getEmailState(ctx);
}

export function validateRequest(body: unknown): JmapRequest {
	if (!isArgumentObject(body)) throw new JmapError("notRequest");
	const request = body as Partial<JmapRequest>;
	if (!Array.isArray(request.using) || !Array.isArray(request.methodCalls)) throw new JmapError("notRequest");
	for (const capability of request.using) {
		if (typeof capability !== "string") throw new JmapError("notRequest");
		const name = capability;
		// A client may list optional IETF extension capabilities on every request, even ones it never
		// calls into, and RFC 8620 §3.3 lets it do that. Ignoring an unimplemented extension only
		// pushes the failure to its method calls, which already answer `unknownMethod`. Capability
		// URNs from any other namespace are a real mismatch between the client and this server.
		if (SUPPORTED_CAPABILITIES.has(name) || name.startsWith(JMAP_CAPABILITY_NAMESPACE)) continue;
		throw new JmapError("unknownCapability", name);
	}
	if (request.methodCalls.length > LIMITS.maxCallsInRequest) throw new JmapError("limit", "Too many method calls", { limit: "maxCallsInRequest" });
	if (request.createdIds !== undefined && (!isArgumentObject(request.createdIds) || Object.values(request.createdIds).some((id) => typeof id !== "string"))) {
		throw new JmapError("notRequest");
	}
	for (const call of request.methodCalls) {
		if (!Array.isArray(call) || call.length !== 3 || typeof call[0] !== "string" || !isArgumentObject(call[1]) || typeof call[2] !== "string") throw new JmapError("notRequest");
	}
	return request as JmapRequest;
}
