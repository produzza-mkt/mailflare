import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";

const source = join(import.meta.dirname, "../src");
const outDir = mkdtempSync(join(tmpdir(), "mailflare-event-api-"));
after(() => rmSync(outDir, { recursive: true, force: true }));
const state = {};
globalThis.calendarEventApiTest = state;
const stubs = {
	"next/server": "export const NextResponse = Response;",
	"@/db": "export const getDb = () => state.getDb();",
	"@/lib/cloudflare": "export const getEnv = () => ({});",
	"@/lib/calendar/api-auth": `
		export const authorizeCalendarRequest = async (_env, _request, scope) => {
			state.scope = scope;
			return { user: { id: "user-1" }, key: null, error: state.authError };
		};
		export const calendarKeyCanSendInvitations = () => state.canSend;
	`,
	"@/lib/email/send": "export const sendEmail = async (_env, input) => state.send(input);",
	"@/lib/deliverability/suppression": "export const assertInviteesAllowed = async () => {};",
	"@/lib/meetings/service": `
		export const cancelMeetingForEvent = async () => {};
		export const ensureMeetingLink = () => {};
		export const findMeetingByRequest = () => {};
		export const holdMeetingInvites = () => {};
	`,
};

await build({
	entryPoints: {
		events: join(source, "app/api/calendar/events/route.ts"),
		event: join(source, "app/api/calendar/events/[eventId]/route.ts"),
		range: join(source, "app/api/calendar/events/utils.ts"),
		attendees: join(source, "lib/calendar/stored-attendees.ts"),
	},
	outdir: outDir,
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	logLevel: "silent",
	plugins: [{
		name: "calendar-route-test",
		setup(builder) {
			builder.onResolve({ filter: /^(next\/server$|@\/)/ }, ({ path }) =>
				Object.hasOwn(stubs, path) ? { path, namespace: "route-test" } : undefined);
			builder.onLoad({ filter: /.*/, namespace: "route-test" }, ({ path }) =>
				({ contents: `const state = globalThis.calendarEventApiTest;\n${stubs[path]}` }));
		},
	}],
});
const { GET } = await import(pathToFileURL(join(outDir, "events.mjs")));
const { DELETE } = await import(pathToFileURL(join(outDir, "event.mjs")));
const { parseEventRange } = await import(pathToFileURL(join(outDir, "range.mjs")));
const { readStoredAttendees } = await import(pathToFileURL(join(outDir, "attendees.mjs")));

const eventsUrl = "https://mailflare.example/api/calendar/events";

test("invalid or reversed event ranges return 400 without querying storage", async () => {
	state.authError = null;
	state.getDb = () => assert.fail("invalid range accessed storage");
	for (const query of [
		"start=invalid",
		"start=2026-01-01&end=invalid",
		"start=2026-02-01&end=2026-01-01",
		"start=2026-01-01&end=2026-01-01",
	]) {
		const response = await GET(new Request(`${eventsUrl}?${query}`));
		assert.equal(response.status, 400, query);
		assert.equal(state.scope, "calendar:read");
	}
});

test("event range validation still follows authorization", async () => {
	state.authError = new Response(null, { status: 403 });
	const response = await GET(new Request(`${eventsUrl}?start=invalid`));
	assert.equal(response.status, 403);
});

test("the date range still defaults to 31 days and accepts explicit multi-year ranges", () => {
	const defaultEnd = parseEventRange(new URLSearchParams("start=2026-01-01"));
	assert.equal(defaultEnd.end.toISOString(), "2026-02-01T00:00:00.000Z");
	const explicitEnd = parseEventRange(new URLSearchParams("start=2026-01-01&end=2030-01-01"));
	assert.equal(explicitEnd.end.toISOString(), "2030-01-01T00:00:00.000Z");
});

test("a cancellation delivery failure reports the failed recipient after deleting the event", async () => {
	const { sent, didDelete, request } = setupDelete({ failed: "unreachable@example.test" });
	const response = await DELETE(request, { params: Promise.resolve({ eventId: "event-1" }) });
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { ok: true, inviteErrors: ["unreachable@example.test"] });
	assert.equal(didDelete(), true);
	assert.deepEqual(sent.map(({ to }) => to), ["guest@example.test", "unreachable@example.test"]);
	for (const { deletedAtSend, content } of sent) {
		assert.equal(deletedAtSend, true);
		assert.match(new TextDecoder().decode(content), /METHOD:CANCEL/);
	}
	assert.equal(state.scope, "calendar:write");
});

test("cancellation without mailbox send permission leaves the event in place", async () => {
	const { sent, didDelete, request } = setupDelete({ canSend: false });
	const response = await DELETE(request, { params: Promise.resolve({ eventId: "event-1" }) });
	assert.equal(response.status, 403);
	assert.equal(didDelete(), false);
	assert.deepEqual(sent, []);
});

test("stored guest lists keep addresses and tolerate older malformed data", () => {
	for (const value of [null, "", "null", "{", "{}", '"a@example.test"']) {
		assert.deepEqual(readStoredAttendees(value), []);
	}
	assert.deepEqual(readStoredAttendees('["a@example.test",null,22,"b@example.test"]'), ["a@example.test", "b@example.test"]);
});

function setupDelete({ failed, canSend = true } = {}) {
	const event = {
		id: "event-1", userId: "user-1", mailboxId: "mailbox-1",
		title: "Meeting", description: "", location: "", repeat: "none",
		startsAt: new Date("2026-10-05T15:00:00Z"), endsAt: new Date("2026-10-05T16:00:00Z"),
		attendees: JSON.stringify(["guest@example.test", "unreachable@example.test"]),
	};
	let deleted = false;
	const sent = [];
	Object.assign(state, {
		authError: null,
		canSend,
		getDb: () => ({
			select: () => ({ from: () => ({ where: () => ({ limit: async () => [event] }) }) }),
			delete: () => ({ where: async () => { deleted = true; } }),
		}),
		send: (input) => {
			sent.push({ to: input.to, content: input.attachments[0].content, deletedAtSend: deleted });
			if (input.to === failed) throw new Error("delivery failed");
		},
	});
	const request = new Request(`${eventsUrl}/event-1`, {
		method: "DELETE",
		body: JSON.stringify({ from: "organizer@example.test" }),
	});
	return { sent, didDelete: () => deleted, request };
}
