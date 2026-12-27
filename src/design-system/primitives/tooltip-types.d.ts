import type { ReactNode } from "react";

export type TooltipProps = {
	label: null | string;
	children: ReactNode;
	className?: string;
	/** Keep the wrapper element when there is no label, so the child is not remounted when a label appears (a field gaining an error while it is being typed in). */
	keepWrapper?: boolean;
	placement?: "auto" | "right";
	/** Off for triggers whose only job is to show the tooltip, so a tap or click keeps it open. */
	closeOnClick?: boolean;
};

export type TooltipPosition = {
	left: number;
	top: number;
};
