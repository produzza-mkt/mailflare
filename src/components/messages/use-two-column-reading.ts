import { useCallback, useLayoutEffect, useState } from "react";

/** `columns` list beside the reader, `split` list above it, `rows` one at a time. */
export type ReadingLayout = "columns" | "split" | "rows";

const STORAGE_KEY = "mailflare-two-column-reading";
const CHANGE_EVENT = "mailflare:two-column-reading-changed";

function readStored(): ReadingLayout {
	try {
		// "on" and "off" are the values stored before there were three layouts.
		const stored = localStorage.getItem(STORAGE_KEY);
		if (stored === "off") return "rows";
		return stored === "split" ? "split" : "columns";
	} catch {
		return "columns";
	}
}

export function useReadingLayout(): [ReadingLayout, (layout: ReadingLayout) => void] {
	const [layout, setLayout] = useState<ReadingLayout>("columns");

	useLayoutEffect(() => {
		const sync = () => setLayout(readStored());
		sync();
		window.addEventListener(CHANGE_EVENT, sync);
		window.addEventListener("storage", sync);
		return () => {
			window.removeEventListener(CHANGE_EVENT, sync);
			window.removeEventListener("storage", sync);
		};
	}, []);

	const update = useCallback((next: ReadingLayout) => {
		try {
			localStorage.setItem(STORAGE_KEY, next === "columns" ? "on" : next === "rows" ? "off" : next);
		} catch {
			// The preference still applies until this page is closed.
		}
		setLayout(next);
		window.dispatchEvent(new Event(CHANGE_EVENT));
	}, []);

	return [layout, update];
}

/** The on/off form that released versions of the Email app (1.0.0 to 1.0.2) import. */
export function useTwoColumnReading(): [boolean, (enabled: boolean) => void] {
	const [layout, setLayout] = useReadingLayout();
	const update = useCallback((enabled: boolean) => setLayout(enabled ? "columns" : "rows"), [setLayout]);
	return [layout !== "rows", update];
}
