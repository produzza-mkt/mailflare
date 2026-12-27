"use client";

import { Fragment, useLayoutEffect, useRef, useState } from "react";
import { MoreVerticalOutline } from "@/components/icons";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "./dropdown-menu";
import { ToolbarButton } from "./toolbar";
import { getVisibleGroupCount } from "./toolbar-utils";
import type { ToolbarGroupsProps } from "./types";

export function ToolbarGroups({ groups, moreLabel, moreButtonClassName, menuItemLayout, menuHighlight, children }: ToolbarGroupsProps) {
	const rowRef = useRef<HTMLDivElement>(null);
	const moreRef = useRef<HTMLDivElement>(null);
	const [visible, setVisible] = useState(groups.length);
	const groupKey = groups.map(({ id }) => id).join("|");

	useLayoutEffect(() => {
		const row = rowRef.current;
		const trigger = moreRef.current;
		if (!row || !trigger) return;
		const elements = Array.from(row.querySelectorAll<HTMLElement>(":scope > [data-toolbar-group]"));
		const update = () => setVisible(getVisibleGroupCount(row.clientWidth - trigger.offsetWidth, elements.map((element) => element.getBoundingClientRect().width)));
		update();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(update);
		observer.observe(row);
		observer.observe(trigger);
		for (const group of elements) observer.observe(group);
		return () => observer.disconnect();
	}, [groupKey]);

	const overflow = groups.slice(visible);
	return (
		<div ref={rowRef} className="relative flex min-w-0 flex-1 items-center overflow-hidden">
			{groups.map((group, index) => (
				<div key={group.id} data-toolbar-group className={cn("flex w-max shrink-0 items-center gap-0.5 px-1", index > 0 && "border-l border-line", index >= visible && "invisible absolute left-0 top-0")}>
					{group.controls}
				</div>
			))}
			<div ref={moreRef} className="flex shrink-0 pl-1">
			<DropdownMenu>
				<DropdownMenuTrigger asChild>
					<ToolbarButton label={moreLabel} icon={<MoreVerticalOutline className="size-4" />} className={cn("size-7 rounded-md data-[state=open]:bg-accent-tint", moreButtonClassName)} disabled={!overflow.length && !children} />
				</DropdownMenuTrigger>
				<DropdownMenuContent density="compact" align="end" itemLayout={menuItemLayout} highlight={menuHighlight}>
					{overflow.map(({ id, menuItems }, index) => (
						<Fragment key={id}>
							{index > 0 && <DropdownMenuSeparator />}
							{menuItems}
						</Fragment>
					))}
					{overflow.length > 0 && children && <DropdownMenuSeparator />}
					{children}
				</DropdownMenuContent>
			</DropdownMenu>
			</div>
		</div>
	);
}
