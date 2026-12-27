import assert from "node:assert/strict";
import test from "node:test";
import { installDom, loadComponent } from "./helpers/dom-component.mjs";

installDom();
// Radix reads these from the global scope.
globalThis.getComputedStyle ??= window.getComputedStyle.bind(window);
globalThis.MutationObserver ??= window.MutationObserver;
globalThis.Event = window.Event;
globalThis.CustomEvent = window.CustomEvent;
globalThis.KeyboardEvent = window.KeyboardEvent;
globalThis.NodeFilter ??= window.NodeFilter;
globalThis.FocusEvent ??= window.FocusEvent;
globalThis.PointerEvent ??= window.PointerEvent ?? window.MouseEvent;
globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };

const { createElement, act } = await import("react");
const { createRoot } = await import("react-dom/client");

const stubs = {
	"@/components/icons": `export const ChevronLeft = () => null; export const X = () => null;`,
	"@/components/language-provider": `export function useLanguage() { return { t: (key) => key }; }`,
};
// The dialog and the store must share one copy of the store, so the store is a small stand-in both sides use.
const shared = (globalThis.__replaceHost ??= { host: null, listeners: new Set() });
stubs["./dialog-replace-host"] = `
import { useSyncExternalStore } from "react";
const shared = globalThis.__replaceHost;
export function useDialogReplaceHost() {
	return useSyncExternalStore((listener) => { shared.listeners.add(listener); return () => shared.listeners.delete(listener); }, () => shared.host, () => null);
}`;
const { Dialog, DialogContent, DialogTitle } = await loadComponent("src/design-system/primitives/dialog.tsx", stubs);
const store = { setDialogReplaceHost(next) { shared.host = next; for (const listener of shared.listeners) listener(); } };

async function mount(t, element) {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	t.after(async () => { await act(async () => root.unmount()); container.remove(); });
	await act(async () => { root.render(element); });
	return container;
}

const dialog = (props = {}, onOpenChange = () => {}) =>
	createElement(Dialog, { open: true, onOpenChange }, createElement(DialogContent, { className: "sm:max-w-[440px]", ...props }, createElement(DialogTitle, null, "Title")));

test("without a host a dialog stacks as usual, with an overlay and a close button", async (t) => {
	await mount(t, dialog());
	assert.ok(document.querySelector(".dialog-overlay"));
	assert.ok(document.querySelector(".dialog-content"));
	assert.equal(document.querySelector(".dialog-view"), null);
});

test("with a host a dialog replaces the view inside it: no overlay, a Back button, the content centred", async (t) => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	t.after(async () => { await act(async () => store.setDialogReplaceHost(null)); host.remove(); });
	await act(async () => store.setDialogReplaceHost(host));
	let closed = 0;
	await mount(t, dialog({}, (open) => { if (!open) closed++; }));
	const view = host.querySelector(".dialog-view");
	assert.ok(view, "the dialog is drawn inside the host");
	assert.equal(document.querySelector(".dialog-overlay"), null);
	assert.equal(document.querySelector(".dialog-content"), null);
	const back = [...view.querySelectorAll("button")].find((button) => button.textContent.includes("common.back"));
	assert.ok(back, "a Back button");
	assert.equal(view.textContent.includes("Title"), true);
	assert.match(view.innerHTML, /sm:max-w-\[440px\]/, "its own width is kept");
	assert.doesNotMatch(view.innerHTML, /-translate-x-1\/2/, "the screen-centring classes are dropped");
	await act(async () => back.click());
	assert.equal(closed, 1, "Back closes it");
});

test("replaceable={false} stacks even while a host is set", async (t) => {
	const host = document.createElement("div");
	document.body.appendChild(host);
	t.after(async () => { await act(async () => store.setDialogReplaceHost(null)); host.remove(); });
	await act(async () => store.setDialogReplaceHost(host));
	await mount(t, dialog({ replaceable: false }));
	assert.equal(host.querySelector(".dialog-view"), null);
	assert.ok(document.querySelector(".dialog-content"));
});
