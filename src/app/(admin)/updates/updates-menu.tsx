"use client";

import { Children, Fragment, type ReactNode } from "react";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/design-system";
import type { SystemOverview } from "@/lib/system/types";
import { cn } from "@/lib/utils";

export type MenuView = "system" | "available" | "installed";
export const MENU_VIEWS: MenuView[] = ["system", "installed", "available"];
export const VIEW_PATHS: Record<MenuView, string> = { system: "/updates", installed: "/updates/installed", available: "/updates/library" };
export const viewOfPath = (path: string): MenuView | null => MENU_VIEWS.find((view) => VIEW_PATHS[view] === path) ?? null;

/** The number next to each menu entry. */
export function viewCounts(data: SystemOverview | undefined): Record<MenuView, number> {
	const items = data?.items ?? [];
	const listed = data?.listed ?? [];
	const missing = items.filter((item) => !item.inBuild && !listed.some((entry) => entry.id === item.id));
	const updates = items.filter((item) => item.inBuild && (item.update?.available || item.listUpdate)).length + (data?.system.update?.available ? 1 : 0);
	// System shows how many updates wait.
	return { system: updates, available: missing.length + listed.length, installed: items.filter((item) => item.inBuild).length };
}

/**
 * The menu on the right of the Updates pages: the three views (search is the top bar, `in:updates`). `view` is null on a
 * page that is none of them (a plugin page). `contentTop` is how far below the top bar the content starts.
 */
export function UpdatesMenu({ view, counts, onSelect, contentTop = 0, children }: { view: MenuView | null; counts: Record<MenuView, number>; onSelect: (view: MenuView) => void; contentTop?: number; /** Above the views with a divider; on large screens level with the page title instead. */ children?: ReactNode }) {
	const { t } = useLanguage();
	return (
		<div className="order-first w-full shrink-0 space-y-3 lg:fixed lg:right-4 lg:w-48" style={{ top: `calc(4rem + ${contentTop}px)` }}>
			{Children.toArray(children).length > 0 && (
				<div className="lg:fixed lg:right-4 lg:top-22 lg:w-48">
					{children}
					<hr className="mt-2 border-neutral-200/70 lg:hidden" />
				</div>
			)}
			<nav aria-label={t("system.title")} className="space-y-px">
				{MENU_VIEWS.map((id) => (
					<Fragment key={id}>
						<Button variant="ghost" size="sm" aria-current={view === id ? "page" : undefined} className={cn("h-8 w-full justify-between rounded-full px-3.5 text-[13.6px] text-neutral-700 hover:bg-neutral-200/60", view === id ? "bg-blue-100 font-semibold hover:bg-blue-100 dark:text-on-fill" : "font-[450]")} onClick={() => onSelect(id)}>
							<span>{t(`system.menu.${id}`)}</span>
							{(id !== "system" || counts.system > 0) && <span className={cn("rounded-full px-2 text-xs font-medium", id === "system" ? "bg-white text-success" : "bg-neutral-200/70")}>{counts[id]}</span>}
						</Button>
						{id === "system" && <hr className="my-2 border-neutral-200/70" />}
					</Fragment>
				))}
			</nav>
		</div>
	);
}
