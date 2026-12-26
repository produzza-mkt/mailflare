import { expect, test } from "@playwright/test";

const EMAIL = "admin@example.com";
const PASSWORD = "demo-password-change-me";

test.beforeAll(async ({ request }) => {
	expect([200, 403]).toContain((await request.post("/api/setup/prepare")).status());
	expect((await request.post("/api/seed?reset=1")).ok()).toBe(true);
});

test("labels nest by their names, and opening one lists what its badge counts", async ({ page, baseURL }) => {
	test.setTimeout(240_000);
	const headers = { Origin: baseURL! };
	const api = page.context().request;
	expect((await api.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD }, headers })).ok()).toBe(true);

	const { messages } = await (await api.get("/api/messages?direction=inbound&status=received&read=unread&limit=25")).json();
	const [message] = messages;
	expect(message).toBeTruthy();
	const ids: Record<string, string> = {};
	for (const name of ["Clientes/AMAS", "Clientes/EFP/Notas", "Reports", "Reports/Opens"]) {
		const created = await api.post("/api/folders", { data: { mailboxId: message.mailboxId, name, color: "#2563eb" }, headers });
		expect(created.ok(), await created.text()).toBe(true);
		ids[name] = (await created.json()).id;
	}
	expect((await api.put(`/api/messages/${message.id}/labels`, { data: { labelId: ids["Reports/Opens"], applied: true }, headers })).ok()).toBe(true);

	await page.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 120_000 });
	const row = (name: string) => page.locator(`a[href="/labels/${ids[name]}"]:visible`).first();
	const arrow = (path: string) => page.locator(`button[aria-label="${path}"]:visible`).first();
	await expect(row("Reports")).toBeVisible({ timeout: 60_000 });
	// Closed: the parent carries the unread of what is under it, and the children stay out of the menu.
	const { counts } = await (await api.get("/api/messages/counts")).json();
	const unread = counts.customFolders[ids["Reports/Opens"]].unread;
	expect(unread).toBeGreaterThan(0);
	await expect(row("Reports")).toHaveText(`Reports${unread}`);
	await expect(row("Reports/Opens")).toHaveCount(0);

	await arrow("Reports").click();
	await expect(row("Reports/Opens")).toHaveText(`Opens${unread}`);
	await expect(row("Reports")).toHaveText("Reports");
	await arrow("Clientes").click();
	await expect(row("Clientes/AMAS")).toHaveText("AMAS");
	await arrow("Clientes/EFP").click();
	await expect(row("Clientes/EFP/Notas")).toHaveText("Notas");

	await row("Reports/Opens").click();
	await page.waitForURL(`**/labels/${ids["Reports/Opens"]}`, { timeout: 60_000 });
	await expect(page.getByText(message.subject).locator("visible=true").first()).toBeVisible({ timeout: 60_000 });
	if (process.env.TREE_SHOTS) await page.screenshot({ path: `${process.env.TREE_SHOTS}/arvore.png` });

	// What was opened stays open after a reload.
	await page.reload({ waitUntil: "domcontentloaded" });
	await expect(row("Clientes/EFP/Notas")).toBeVisible({ timeout: 60_000 });
});
