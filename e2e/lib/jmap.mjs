// Minimal RFC 8620/8621 JMAP client (HTTP Basic with an app password), written from the RFCs, not from Mailflare code.
import { web } from "./stack.mjs";

export async function jmapSession(user, key, host = "mail.e2e.test") {
	const auth = `Basic ${Buffer.from(`${user}:${key}`).toString("base64")}`;
	let path = "/.well-known/jmap";
	for (let i = 0; i < 3; i++) {
		const res = await web({ host, path, headers: { Authorization: auth, Accept: "application/json" } });
		if (res.status >= 300 && res.status < 400 && res.headers.location) {
			path = new URL(res.headers.location, `https://${host}`).pathname;
			continue;
		}
		if (res.status !== 200) return { status: res.status, text: res.text.slice(0, 300) };
		const session = res.json();
		const accountId = session.primaryAccounts?.["urn:ietf:params:jmap:mail"] ?? Object.keys(session.accounts ?? {})[0];
		const apiPath = new URL(session.apiUrl, `https://${host}`).pathname;
		return {
			status: 200,
			session,
			accountId,
			async call(methodCalls) {
				const r = await web({ host, method: "POST", path: apiPath, headers: { Authorization: auth }, body: { using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"], methodCalls } });
				return { status: r.status, body: r.json() ?? r.text };
			},
		};
	}
	return { status: 0, text: "too many redirects" };
}

/** Subjects of the newest `limit` emails in the account (Email/query + Email/get, back-reference). */
export async function jmapSubjects(client, limit = 100) {
	const r = await client.call([
		["Email/query", { accountId: client.accountId, sort: [{ property: "receivedAt", isAscending: false }], limit }, "q"],
		["Email/get", { accountId: client.accountId, "#ids": { resultOf: "q", name: "Email/query", path: "/ids" }, properties: ["subject", "messageId", "mailboxIds"] }, "g"],
	]);
	if (r.status !== 200) return { status: r.status, body: r.body };
	const get = r.body.methodResponses.find((m) => m[0] === "Email/get");
	const query = r.body.methodResponses.find((m) => m[0] === "Email/query");
	return { status: 200, total: query?.[1]?.total, list: get?.[1]?.list ?? [], raw: r.body.methodResponses.filter((m) => m[0] === "error") };
}
