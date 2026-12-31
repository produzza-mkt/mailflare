import { devices, expect, test } from "@playwright/test";

const EMAIL = "admin@example.com";
const PASSWORD = "demo-password-change-me";

test.beforeAll(async ({ request }) => {
	const prepared = await request.post("/api/setup/prepare");
	expect([200, 403]).toContain(prepared.status());
	expect((await request.post("/api/seed?reset=1")).ok()).toBe(true);
});

test("the code shown in Settings signs a phone in once, and the other devices can be signed out", async ({ page, browser, baseURL }) => {
	test.setTimeout(150_000);
	page.setDefaultTimeout(25_000);
	expect((await page.request.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD }, headers: { Origin: baseURL! } })).ok()).toBe(true);
	await page.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 60_000 });
	await page.getByRole("button", { name: "Open account menu" }).click();
	await page.getByRole("link", { name: "Use on your phone" }).click();
	await page.getByRole("button", { name: "Show the QR code" }).click();
	await page.locator("#step-up-password").fill(PASSWORD);
	const created = page.waitForResponse((response) => response.url().endsWith("/api/auth/phone-link") && response.request().method() === "POST");
	await page.locator("#step-up-password").press("Enter");
	const { url } = await (await created).json() as { url: string };
	await expect(page.getByRole("img", { name: /Point the phone/ })).toBeVisible();
	if (process.env.PHONE_SHOTS) await page.screenshot({ path: `${process.env.PHONE_SHOTS}/qr.png` });

	const phone = await browser.newContext({ ...devices["Pixel 7"], baseURL });
	const screen = await phone.newPage();
	// Another account was already on this phone: its stored token must not outlive the new sign-in.
	await screen.goto("/login");
	await screen.evaluate(() => localStorage.setItem("mailflare-session-token", "old-account"));
	await screen.goto(url);
	await expect(screen.getByText(EMAIL)).toBeVisible();
	expect(screen.url()).toBe(`${baseURL}/phone`);
	expect((await phone.cookies()).some((cookie) => cookie.name === "ep_session")).toBe(false);
	if (process.env.PHONE_SHOTS) await screen.screenshot({ path: `${process.env.PHONE_SHOTS}/confirma.png` });
	await screen.getByRole("button", { name: "Sign in" }).click();
	await expect(screen.getByRole("button", { name: "Open the email" })).toBeVisible();
	if (process.env.PHONE_SHOTS) await screen.screenshot({ path: `${process.env.PHONE_SHOTS}/pronto.png` });
	expect((await phone.request.get("/api/auth/me")).status()).toBe(200);
	const stored = await screen.evaluate(() => localStorage.getItem("mailflare-session-token"));
	expect(stored).toBeTruthy();
	expect(stored).not.toBe("old-account");

	const other = await browser.newContext({ baseURL });
	const late = await other.newPage();
	await late.goto(url);
	await expect(late.getByText(/expired or was already used/)).toBeVisible();

	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "Sign out other devices" }).click();
	await page.getByRole("alertdialog").or(page.getByRole("dialog").last()).getByRole("button").last().click();
	await expect(page.getByText("The other devices were signed out.")).toBeVisible();
	expect((await phone.request.get("/api/auth/me")).status()).toBe(401);
	expect((await page.request.get("/api/auth/me")).status()).toBe(200);
});
