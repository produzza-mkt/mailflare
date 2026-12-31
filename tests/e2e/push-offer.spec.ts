import { devices, expect, test } from "@playwright/test";

const EMAIL = "admin@example.com";
const PASSWORD = "demo-password-change-me";

test.beforeAll(async ({ request }) => {
	const prepared = await request.post("/api/setup/prepare");
	expect([200, 403]).toContain(prepared.status());
	expect((await request.post("/api/seed?reset=1")).ok()).toBe(true);
});

/** A phone with the app installed. Chromium has no push service in tests, so the browser's side of it is simulated. */
async function installedApp(standalone: boolean) {
	const real = window.matchMedia.bind(window);
	window.matchMedia = (query: string) => query.includes("standalone") ? ({ ...real(query), matches: standalone, addEventListener() {}, removeEventListener() {} }) as MediaQueryList : real(query);
	const json = { endpoint: "https://fcm.googleapis.com/fcm/send/test", keys: { p256dh: "x", auth: "y" } };
	let permission: NotificationPermission = "default";
	let subscription: unknown = null;
	Object.defineProperty(Notification, "permission", { get: () => permission });
	Notification.requestPermission = async () => (permission = "granted");
	PushManager.prototype.getSubscription = async () => subscription as PushSubscription | null;
	PushManager.prototype.subscribe = async () => (subscription = { ...json, toJSON: () => json, unsubscribe: async () => true }) as unknown as PushSubscription;
}

test("the installed app offers alerts once, and a browser tab does not", async ({ browser, baseURL }) => {
	test.setTimeout(150_000);
	const saved: string[] = [];
	const open = async (standalone: boolean) => {
		const context = await browser.newContext({ ...devices["Pixel 7"], baseURL });
		await context.addInitScript(installedApp, standalone);
		await context.route("**/api/push/config", (route) => route.fulfill({ json: { enabled: true, publicKey: "BA" } }));
		await context.route("**/api/push/subscriptions", (route) => { saved.push(route.request().method()); return route.fulfill({ json: { ok: true } }); });
		expect((await context.request.post("/api/auth/login", { data: { email: EMAIL, password: PASSWORD }, headers: { Origin: baseURL! } })).ok()).toBe(true);
		const page = await context.newPage();
		const asked = page.waitForResponse("**/api/push/config", { timeout: 60_000 }).catch(() => null);
		await page.goto("/inbox", { waitUntil: "domcontentloaded", timeout: 60_000 });
		if (standalone) await asked;
		return page;
	};

	const app = await open(true);
	const offer = app.getByRole("button", { name: "Turn on notifications" });
	await expect(offer).toBeVisible({ timeout: 25_000 });
	// The opening splash covers the page; a trial click waits until the button can really be tapped.
	await offer.click({ trial: true });
	if (process.env.PHONE_SHOTS) await app.screenshot({ path: `${process.env.PHONE_SHOTS}/avisos.png` });
	await offer.click();
	await expect(offer).toBeHidden();
	expect(saved).toEqual(["POST"]);

	const refused = await open(true);
	await refused.getByRole("button", { name: "Dismiss notification" }).click();
	await refused.reload({ waitUntil: "domcontentloaded" });
	await refused.waitForResponse("**/api/push/config");
	await refused.waitForTimeout(1_000);
	await expect(refused.getByRole("button", { name: "Turn on notifications" })).toBeHidden();

	const tab = await open(false);
	await tab.waitForTimeout(5_000);
	await expect(tab.getByRole("button", { name: "Turn on notifications" })).toBeHidden();
});
