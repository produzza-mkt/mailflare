import assert from "node:assert/strict";
import test from "node:test";
import { OWNER, call, loadRoutes, request, seed } from "./promotions-route-harness.mjs";

const m = await loadRoutes("label-view", `
	export { GET as list } from "./packages/plugin-app-email/src/routes/messages/route.ts";
	export { GET as counts } from "./packages/plugin-app-email/src/routes/messages/counts/route.ts";
	export { GET as navigation } from "./packages/plugin-app-email/src/routes/messages/navigation/route.ts";
	export { GET as labels, PUT as setLabel } from "./packages/plugin-app-email/src/routes/messages/[messageId]/labels/route.ts";
	export { getMessageQueryParams } from "./src/hooks/utils.ts";
	export { getListMembershipContext, messageMatchesFolder } from "./src/lib/messages/list-membership.ts";
	export { buildFolderTree, folderTreeUnread, folderTreeHas } from "./src/lib/folders/tree.ts";
`);

async function fixture(t) {
	const database = await seed(t, m, { user: OWNER });
	const soon = Math.floor(Date.now() / 1000) + 86400;
	database.db.exec(`
		INSERT INTO folders (id, user_id, mailbox_id, name, color, created_at) VALUES ('X', 'u', 'a', 'Reports/Opens', '#111111', 1), ('Y', 'u', 'a', 'Reports', '#111111', 1);
		INSERT INTO mailbox_promotion_settings (mailbox_id, mode, updated_at) VALUES ('a', 'separate', 1);
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, status, category, folder_id, snoozed_until, read, created_at) VALUES
			('inbox', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'received', NULL, NULL, NULL, 0, 1),
			('filed', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'received', NULL, 'X', NULL, 0, 2),
			('archived', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'archived', NULL, NULL, NULL, 0, 3),
			('snoozed', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'received', NULL, NULL, ${soon}, 1, 4),
			('promo', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'received', 'promotions', NULL, NULL, 0, 5),
			('sent', 'u', 'a', 'outbound', 'a@one.test', 'x@x.test', 'sent', NULL, NULL, NULL, 1, 6),
			('trash', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'trash', NULL, NULL, NULL, 0, 7),
			('spam', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'spam', NULL, NULL, NULL, 0, 8),
			('other', 'u', 'a', 'inbound', 'x@x.test', 'a@one.test', 'received', NULL, NULL, NULL, 0, 9);
		INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at)
			SELECT 'l-' || id, 'X', 'a', id, 1 FROM messages WHERE id <> 'other';
		INSERT INTO conversation_labels (id, folder_id, mailbox_id, thread_key, created_at) VALUES ('second', 'Y', 'a', 'filed', 1);
	`);
}
const listUrl = (labelId, filters = {}) => `/api/messages?${m.getMessageQueryParams("inbox", "a", { labelId, ...filters })}`;
const EXPECTED = ["archived", "filed", "inbox", "promo", "sent", "snoozed"];

test("a label lists everything that carries it except spam and trash, and the badge agrees", async (t) => {
	await fixture(t);
	const { counts } = (await call(m.counts, request("/api/messages/counts?mailboxId=a"))).body;
	for (const [label, expected] of [["X", EXPECTED], ["Y", ["filed"]]]) {
		const { body } = await call(m.list, request(listUrl(label)));
		assert.deepEqual(body.messages.map((row) => row.id).sort(), expected);
		assert.equal(body.total, counts.customFolders[label].total);
		const grouped = await call(m.list, request(listUrl(label, { group: "thread" })));
		assert.equal(grouped.body.total, expected.length);
		const navigation = await call(m.navigation, request(`/api/messages/navigation?folder=inbox&mailboxId=a&labelId=${label}`));
		assert.deepEqual(navigation.body.messages.map((row) => row.id).sort(), expected);
	}
	assert.equal(counts.customFolders.X.unread, 4);
	assert.equal(counts.customFolders.Y.unread, 1);
});

// IMAP, JMAP and the move action write only messages.folder_id, with no label row.
test("mail filed in a folder by IMAP shows under that label, and removing the label returns it to the Inbox", async (t) => {
	await fixture(t);
	const db = globalThis.__mailflareNodeEnv.DB.db;
	db.exec(`UPDATE messages SET folder_id = 'Y', thread_id = 'th' WHERE id = 'other'; UPDATE messages SET thread_id = 'th' WHERE id = 'inbox'`);
	const ids = async (url) => (await call(m.list, request(url))).body.messages.map((row) => row.id).sort();
	const inbox = `/api/messages?${m.getMessageQueryParams("inbox", "a", {})}`;
	const countY = async () => (await call(m.counts, request("/api/messages/counts?mailboxId=a"))).body.counts.customFolders.Y;

	assert.deepEqual(await ids(listUrl("Y")), ["filed", "other"]);
	assert.equal((await countY()).total, 2);
	assert.equal((await countY()).unread, 2);
	assert.deepEqual(await ids("/api/messages?mailboxId=a&q=label:reports"), ["filed", "other"]);
	// Only the moved message is filed: the rest of its thread stays in the Inbox.
	assert.equal((await ids(inbox)).includes("other"), false);
	assert.equal((await ids(inbox)).includes("inbox"), true);
	const { body } = await call(m.list, request(listUrl("Y")));
	assert.deepEqual(body.messages.find((row) => row.id === "other").labels.map((label) => label.id), ["Y"]);

	const context = { params: Promise.resolve({ messageId: "other" }) };
	const before = await m.labels(request("/api/messages/other/labels"), context);
	assert.equal((await before.json()).labels.some((label) => label.id === "Y"), true);
	const changes = () => db.prepare("SELECT count(*) AS n FROM jmap_changes WHERE object_id = 'other'").get().n;
	const changesBefore = changes();
	const removed = await m.setLabel(request("/api/messages/other/labels", { method: "PUT", body: { labelId: "Y", applied: false } }), context);
	assert.equal((await removed.json()).labels.some((label) => label.id === "Y"), false);
	// IMAP and JMAP clients learn about the move from the change log.
	assert.ok(changes() > changesBefore);
	assert.deepEqual(await ids(listUrl("Y")), ["filed"]);
	assert.equal((await ids(inbox)).includes("other"), true);
});

test("the read filter of a label never lists a conversation that still has unread mail", async (t) => {
	await fixture(t);
	globalThis.__mailflareNodeEnv.DB.db.exec("UPDATE messages SET thread_id = 'th' WHERE id IN ('sent', 'archived')");
	const { body } = await call(m.list, request(listUrl("X", { group: "thread", read: "read" })));
	assert.deepEqual(body.messages.map((row) => row.id), ["snoozed"]);
});

test("each mailbox counts its Inbox unread apart from all unread mail", async (t) => {
	await fixture(t);
	const { counts } = (await call(m.counts, request("/api/messages/counts"))).body;
	const mailbox = counts.mailboxes.find((entry) => entry.mailboxId === "a");
	assert.equal(mailbox.inboxUnread, 2);
	assert.equal(counts.folders.inbox.unread, 2);
});

test("a cached label list keeps filed, archived and snoozed rows and drops trash", () => {
	const context = m.getListMembershipContext(m.getMessageQueryParams("inbox", "a", { labelId: "X" }));
	assert.equal(context.folder, "label");
	const state = { status: "received", folderId: "X", snoozedUntil: null, starred: false };
	assert.equal(m.messageMatchesFolder(state, context.folder), true);
	assert.equal(m.messageMatchesFolder({ ...state, status: "archived", folderId: null }, context.folder), true);
	assert.equal(m.messageMatchesFolder({ ...state, status: "trash" }, context.folder), false);
	assert.equal(m.messageMatchesFolder({ ...state, status: "spam" }, context.folder), false);
});

test("label names become a tree, with a parent made up when none exists", () => {
	const folder = (id, name) => ({ id, name });
	const tree = m.buildFolderTree([folder("1", "Clientes/AMAS"), folder("2", "Clientes/B/C"), folder("3", "Reports"), folder("4", "Reports/Opens"), folder("5", "a//b")]);
	assert.deepEqual(tree.map((node) => [node.name, node.folder?.id]), [["a//b", "5"], ["Clientes", undefined], ["Reports", "3"]]);
	const [, clientes, reports] = tree;
	assert.deepEqual(clientes.children.map((node) => [node.name, node.path, node.folder?.id]), [["AMAS", "Clientes/AMAS", "1"], ["B", "Clientes/B", undefined]]);
	assert.equal(m.folderTreeUnread(reports, { 3: { unread: 2 }, 4: { unread: 5 } }), 7);
	assert.equal(m.folderTreeHas(clientes, "2"), true);
	assert.equal(m.folderTreeHas(clientes, "4"), false);
});
