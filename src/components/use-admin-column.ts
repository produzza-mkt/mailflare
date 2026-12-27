"use client";

import { useEffect, useState } from "react";

// Room the fixed Updates menu needs, and the usual space at the side of a page, in pixels.
const RIGHT_MENU_SPACE = 224;
const PAGE_SPACE = 32;
const HEADER_GAP = 12;

/**
 * Keeps the header search and the page content in one column. Each has something different at its end (the header
 * buttons; the assistant panel, scrollbar and Updates menu), so both give up the wider of the two and centre in what
 * is left. Returns the CSS variables to put on an element that contains both: `--search-gap` and `--main-pad`.
 */
export function useAdminColumn(column: HTMLElement | null, main: HTMLElement | null, actions: HTMLElement | null, hasRightMenu: boolean) {
	const [space, setSpace] = useState<{ searchGap: number; mainPad: number } | null>(null);

	useEffect(() => {
		if (!column || !main || !actions) return;
		const wide = window.matchMedia("(min-width: 1024px)");
		function measure() {
			const rtl = getComputedStyle(column!).direction === "rtl";
			const outer = column!.getBoundingClientRect();
			const inner = main!.getBoundingClientRect();
			const buttons = actions!.getBoundingClientRect();
			const beside = (rtl ? inner.left - outer.left : outer.right - inner.right) + main!.offsetWidth - main!.clientWidth;
			const header = (rtl ? buttons.right - outer.left : outer.right - buttons.left) + HEADER_GAP;
			const end = Math.max(header, beside + (hasRightMenu && wide.matches ? RIGHT_MENU_SPACE : PAGE_SPACE));
			setSpace({ searchGap: end - header, mainPad: end - beside });
		}
		measure();
		const observer = new ResizeObserver(measure);
		for (const element of [column, main, actions]) observer.observe(element);
		wide.addEventListener("change", measure);
		return () => {
			observer.disconnect();
			wide.removeEventListener("change", measure);
		};
	}, [column, main, actions, hasRightMenu]);

	return space ? ({ "--search-gap": `${space.searchGap}px`, "--main-pad": `${space.mainPad}px` } as React.CSSProperties) : undefined;
}
