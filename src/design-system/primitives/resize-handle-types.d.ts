export type ResizeHandleProps = {
	label: string;
	/** `horizontal` sits on the bottom edge and reports vertical movement. */
	orientation?: "vertical" | "horizontal";
	onResizeStart?: () => void;
	onResize: (delta: number) => void;
	onResizeEnd?: () => void;
};
