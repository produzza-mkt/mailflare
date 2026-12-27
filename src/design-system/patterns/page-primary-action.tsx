"use client";

import { useLayoutEffect, useState, type CSSProperties, type ReactNode } from "react";
import { cn } from "@/lib/utils";

// Space kept between the content and a button placed beside it, and below a floating one, in pixels.
const BESIDE_GAP = 16;
const BOTTOM = 24;
// Where the button beside the content stays once the header has scrolled up, below the top of the page.
const STUCK_TOP = 8;

/**
 * A page's one primary action. Level with the page header and ending where the element marked
 * `data-page-action-edge` ends (the top bar's buttons) when there is room beside the content; otherwise floating at
 * the bottom, ending with the content. Beside the content it stays at the top while the page scrolls. Rendered by `PageHeader` through `primaryAction`.
 */
export function PagePrimaryAction({ children }: { children: ReactNode }) {
	const [element, setElement] = useState<HTMLDivElement | null>(null);
	const [style, setStyle] = useState<CSSProperties>({ position: "absolute", visibility: "hidden" });

	useLayoutEffect(() => {
		const header = element?.parentElement;
		if (!element || !header) return;
		const main = header.closest("main");
		let floating = false;
		function measure() {
			const content = header!.getBoundingClientRect();
			const edge = document.querySelector("[data-page-action-edge]")?.getBoundingClientRect();
			// The assistant panel narrows the page, so never reach past the page itself.
			const end = edge && main ? Math.min(edge.right, main.getBoundingClientRect().right - BESIDE_GAP) : (edge?.right ?? content.right);
			const beside = end - content.right;
			floating = beside < element!.offsetWidth + BESIDE_GAP;
			const top = main ? main.getBoundingClientRect().top + STUCK_TOP : 0;
			const next: CSSProperties = floating
				? { position: "fixed", right: window.innerWidth - content.right, bottom: `calc(${BOTTOM}px + env(safe-area-inset-bottom))` }
				: main && content.top < top
					? { position: "fixed", right: window.innerWidth - end, top }
					: { position: "absolute", right: -beside, top: 0 };
			// Scrolling measures often; keep the same object when nothing moved.
			setStyle((current) => (JSON.stringify(current) === JSON.stringify(next) ? current : next));
			// Keeps the last row of the page clear of the floating button.
			if (main) main.style.paddingBottom = floating ? "6rem" : "";
		}
		measure();
		const observer = new ResizeObserver(measure);
		for (const target of [element, header, main]) if (target) observer.observe(target);
		window.addEventListener("resize", measure);
		main?.addEventListener("scroll", measure, { passive: true });
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", measure);
			main?.removeEventListener("scroll", measure);
			if (main) main.style.paddingBottom = "";
		};
	}, [element]);

	return <div ref={setElement} style={style} className={cn("z-20 flex items-center gap-2", style.bottom !== undefined && "[&_button]:shadow-lg")}>{children}</div>;
}
