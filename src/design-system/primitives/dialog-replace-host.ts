"use client";

import { useSyncExternalStore } from "react";

// A modal that owns a full-size layer (the settings modal) registers it here. Any dialog opened
// while it is registered draws inside that layer, in place of the view underneath, instead of
// stacking a second modal on top.
let host: HTMLElement | null = null;
const listeners = new Set<() => void>();

/** Sets (or clears, with null) the layer that dialogs replace the current view in. */
export function setDialogReplaceHost(next: HTMLElement | null): void {
	if (host === next) return;
	host = next;
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** The registered layer, or null when dialogs open as usual. */
export function useDialogReplaceHost(): HTMLElement | null {
	return useSyncExternalStore(subscribe, () => host, () => null);
}
