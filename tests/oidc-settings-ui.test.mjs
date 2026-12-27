import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { installDom, loadComponent } from "./helpers/dom-component.mjs";

installDom();

const { createElement, act, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

// The handlers are async: let every awaited stub settle inside the same act.
async function click(element) {
	await act(async () => {
		element.click();
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

const button = (container, text) => {
	const found = [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === text);
	assert.ok(found, `button ${text}`);
	return found;
};
const dialogAction = (container) => container.querySelector("[data-step-up]")?.getAttribute("data-step-up") ?? null;
const alertText = (container) => container.querySelector('[role="alert"]')?.textContent ?? null;
const noticeText = (container) => container.querySelector('[role="status"]')?.textContent ?? null;

const PAGE = "https://mail.example/settings/security";
// JSDOM performs only same-document (fragment) navigations, so the stubbed provider URL differs from
// the page by its fragment alone: the address bar then shows whether the browser was sent there.
const PROVIDER_URL = `${PAGE}#idp-authorize`;

const en = readFileSync(new URL("../src/lib/i18n/en.json", import.meta.url), "utf8");
const english = JSON.parse(en);

const stubs = {
	"@/components/language-provider": `export function useLanguage() { return { t: (key, vars) => (vars ? key + JSON.stringify(vars) : key) }; }`,
	"@/design-system": `
import React from "react";
export function Button({ children, variant, size, asChild, ...props }) { return React.createElement("button", props, children); }
export function Alert({ children, tone, shape, ...props }) { return React.createElement("div", props, children); }`,
	"react-hot-toast": `export default { success: (message) => globalThis.__oidcSettings.toasts.push(message) };`,
	"./security-status-store": `
export function useSecurityStatus() { return { status: globalThis.__oidcSettings.status, error: false, loading: false }; }
export async function refreshSecurityStatus(force) { globalThis.__oidcSettings.events.push(["refreshSecurityStatus", force]); }`,
	"./step-up-dialog": `
import React from "react";
export function StepUpDialog({ open, action, onAuthorized, onOpenChange }) {
	if (!open) return null;
	return React.createElement("div", { "data-step-up": action },
		React.createElement("button", { type: "button", onClick: async () => { if ((await onAuthorized("tok-12345678")) !== true) onOpenChange(false); } }, "authorize"));
}`,
	"./oidc-settings-utils": `
import { ClientRequestError } from "@/lib/http/client-error";
const s = () => globalThis.__oidcSettings;
// "network": fetch rejected; "proxy page": res.json() threw; null: JSON without a code; anything else: that code.
function fail(failure) {
	if (failure === "network") throw new TypeError("Failed to fetch");
	if (failure === "proxy page") throw new SyntaxError("Unexpected token '<'");
	throw new ClientRequestError("Request failed", failure ?? undefined);
}
export async function startOidcLink(stepUpToken) {
	s().events.push(["startOidcLink", stepUpToken]);
	if ("linkFailure" in s()) fail(s().linkFailure);
	return s().linkUrl;
}
export async function unlinkOidc(stepUpToken) {
	s().events.push(["unlinkOidc", stepUpToken]);
	if ("unlinkFailure" in s()) fail(s().unlinkFailure);
}`,
};

// The real English catalog with the app's placeholder rule, so a text reads as the user sees it.
const englishStubs = {
	...stubs,
	"@/components/language-provider": `
const en = ${en};
export function useLanguage() {
	return { t: (key, vars) => {
		const text = en[key];
		if (text === undefined) throw new Error("missing translation key " + key);
		return text.replace(/\\{(\\w+)\\}/g, (match, name) => (vars && Object.hasOwn(vars, name) ? String(vars[name] ?? "") : match));
	} };
}`,
};

const { OidcSettings } = await loadComponent("src/components/settings/oidc-settings.tsx", stubs);
const { OidcSettings: EnglishOidcSettings } = await loadComponent("src/components/settings/oidc-settings.tsx", englishStubs);

const passkey = { id: "p1", name: "Key", createdAt: "2026-01-01T00:00:00.000Z", lastUsedAt: null, backedUp: false, deviceType: "singleDevice", aaguid: null };
const status = (overrides = {}) => ({
	passwordSet: true,
	passwordLoginEnabled: true,
	requireSecondFactor: false,
	totpEnabled: false,
	recoveryCodesLeft: 0,
	passkeys: [passkey],
	oidc: { label: "Acme ID", linked: true, linkedAt: "2026-11-01T00:00:00.000Z" },
	...overrides,
});
const notLinked = (overrides = {}) => status({ oidc: { label: "Acme ID", linked: false, linkedAt: null }, ...overrides });

function reset(state, url = "/settings/security") {
	globalThis.__oidcSettings = { events: [], toasts: [], linkUrl: PROVIDER_URL, ...state };
	window.history.replaceState(null, "", url);
}

test("renders nothing while single sign-on is off or the status is loading", async (t) => {
	for (const current of [null, status({ oidc: null })]) {
		reset({ status: current });
		const container = await mount(t, createElement(OidcSettings));
		assert.equal(container.innerHTML, "");
	}
});

test("not linked: Link asks for a step-up for oidc.link, then sends the browser to the provider", async (t) => {
	reset({ status: notLinked() });
	const container = await mount(t, createElement(OidcSettings));
	assert.equal(dialogAction(container), null, "no dialog before the click");
	await click(button(container, 'oidc.link{"label":"Acme ID"}'));
	assert.equal(dialogAction(container), "oidc.link");
	const entries = window.history.length;
	await click(button(container, "authorize"));
	assert.deepEqual(globalThis.__oidcSettings.events, [["startOidcLink", "tok-12345678"]]);
	assert.equal(window.location.href, PROVIDER_URL, "the browser was sent to the returned URL");
	assert.equal(window.history.length, entries + 1, "as a new history entry, so Back returns here");
	assert.equal(alertText(container), null);
});

test("a link that cannot start shows the error and sends the browser nowhere", async (t) => {
	for (const [failure, text] of [["rate_limited", "authError.rateLimited"], ["network", "authError.oidcFailed"]]) {
		reset({ status: notLinked(), linkFailure: failure });
		const container = await mount(t, createElement(OidcSettings));
		await click(button(container, 'oidc.link{"label":"Acme ID"}'));
		const entries = window.history.length;
		await click(button(container, "authorize"));
		assert.deepEqual(globalThis.__oidcSettings.events, [["startOidcLink", "tok-12345678"]], failure);
		assert.equal(alertText(container), text, failure);
		assert.equal(window.location.href, PAGE, `${failure}: no navigation`);
		assert.equal(window.history.length, entries, `${failure}: no history entry`);
		assert.equal(dialogAction(container), null, `${failure}: the dialog closed`);
	}
});

test("linked: Unlink asks for a step-up for oidc.unlink, unlinks, refreshes the status and confirms", async (t) => {
	reset({ status: status() });
	const container = await mount(t, createElement(OidcSettings));
	await click(button(container, "oidc.unlink"));
	assert.equal(dialogAction(container), "oidc.unlink");
	await click(button(container, "authorize"));
	assert.deepEqual(globalThis.__oidcSettings.events, [["unlinkOidc", "tok-12345678"], ["refreshSecurityStatus", true]]);
	assert.deepEqual(globalThis.__oidcSettings.toasts, ['oidc.unlinkedNotice{"label":"Acme ID"}']);
	assert.equal(noticeText(container), null, "no text in the card");
	assert.equal(alertText(container), null);
	assert.equal(dialogAction(container), null, "the dialog closed");
});

test("an unlink failure without a known code names the provider instead of showing {label}", async (t) => {
	for (const failure of ["network", "proxy page", null, "teapot"]) {
		reset({ status: status(), unlinkFailure: failure });
		const container = await mount(t, createElement(EnglishOidcSettings));
		await click(button(container, english["oidc.unlink"]));
		await click(button(container, "authorize"));
		assert.equal(alertText(container), english["oidc.unlinkFailed"].replace("{label}", "Acme ID"), String(failure));
		assert.equal(noticeText(container), null, String(failure));
		assert.deepEqual(globalThis.__oidcSettings.events, [["unlinkOidc", "tok-12345678"]], `${failure}: no status refresh`);
	}
	// Control: a code the server names keeps its own text.
	reset({ status: status(), unlinkFailure: "last_method" });
	const container = await mount(t, createElement(EnglishOidcSettings));
	await click(button(container, english["oidc.unlink"]));
	await click(button(container, "authorize"));
	assert.equal(alertText(container), english["authError.lastMethod"]);
});

test("password sign-in off and no passkey: Unlink opens no dialog and says why", async (t) => {
	reset({ status: status({ passwordSet: false, passwordLoginEnabled: false, passkeys: [] }) });
	const container = await mount(t, createElement(EnglishOidcSettings));
	await click(button(container, english["oidc.unlink"]));
	assert.equal(dialogAction(container), null, "no dialog with nothing to press");
	assert.equal(alertText(container), english["authError.lastMethod"]);
	assert.deepEqual(globalThis.__oidcSettings.events, [], "no request");
	// Controls: a passkey, or a usable password, still opens the dialog.
	for (const current of [status({ passwordSet: false, passwordLoginEnabled: false }), status({ passkeys: [] })]) {
		reset({ status: current });
		const other = await mount(t, createElement(EnglishOidcSettings));
		await click(button(other, english["oidc.unlink"]));
		assert.equal(dialogAction(other), "oidc.unlink");
		assert.equal(alertText(other), null);
	}
});

test("?oidc=linked confirms the link, refreshes the status once and leaves the address bar", async (t) => {
	reset({ status: status() }, "/settings/security?tab=security&oidc=linked#oidc");
	const container = await mount(t, createElement(StrictMode, null, createElement(OidcSettings)));
	assert.deepEqual(globalThis.__oidcSettings.toasts, ['oidc.linkedNotice{"label":"Acme ID"}']);
	assert.equal(noticeText(container), null, "no text in the card");
	assert.deepEqual(globalThis.__oidcSettings.events, [["refreshSecurityStatus", true]]);
	assert.equal(window.location.pathname + window.location.search + window.location.hash, "/settings/security?tab=security#oidc");
});

test("?oidc=error shows the failure and leaves the address bar", async (t) => {
	reset({ status: notLinked() }, "/settings/security?oidc=error");
	const container = await mount(t, createElement(StrictMode, null, createElement(OidcSettings)));
	assert.equal(alertText(container), "authError.oidcFailed");
	assert.deepEqual(globalThis.__oidcSettings.toasts, []);
	assert.deepEqual(globalThis.__oidcSettings.events, []);
	assert.equal(window.location.pathname + window.location.search, "/settings/security");
});

test("?oidc=error&reason=… shows that reason and leaves both words out of the address bar", async (t) => {
	reset({ status: notLinked() }, "/settings/security?oidc=error&reason=token_exchange");
	const container = await mount(t, createElement(StrictMode, null, createElement(OidcSettings)));
	assert.match(alertText(container), /^oidc\.reason\.token_exchange\{"label":/);
	assert.equal(window.location.pathname + window.location.search, "/settings/security");
	reset({ status: notLinked() }, "/settings/security?oidc=error&reason=not-a-reason");
	const other = await mount(t, createElement(StrictMode, null, createElement(OidcSettings)));
	assert.equal(alertText(other), "authError.oidcFailed");
});

test("StrictMode's second effect does not read ?oidc= again even while the query is still there", async (t) => {
	reset({ status: status() }, "/settings/security?oidc=linked");
	// A history that has not yet dropped the query: only the ref guard can stop the second effect.
	const original = window.history.replaceState;
	window.history.replaceState = () => {};
	t.after(() => { window.history.replaceState = original; });
	await mount(t, createElement(StrictMode, null, createElement(OidcSettings)));
	assert.deepEqual(globalThis.__oidcSettings.events, [["refreshSecurityStatus", true]]);
});

test("the row shows the linked date in place of the description once linked", async (t) => {
	reset({ status: notLinked() });
	const before = await mount(t, createElement(OidcSettings));
	assert.ok(before.textContent.includes('oidc.settingsDescription{"label":"Acme ID"}'));
	assert.ok(!before.textContent.includes("oidc.linkedSince"));
	reset({ status: status() });
	const after = await mount(t, createElement(OidcSettings));
	assert.ok(after.textContent.includes("oidc.linkedSince"));
	assert.ok(!after.textContent.includes("oidc.settingsDescription"));
});
