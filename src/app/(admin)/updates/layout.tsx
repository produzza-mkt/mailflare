"use client";

import { usePathname } from "next/navigation";
import { SystemScreen } from "./screen";
import { viewOfPath } from "./updates-menu";

/** One screen for the three views, so it stays mounted between them. A plugin page draws itself. */
export default function UpdatesLayout({ children }: { children: React.ReactNode }) {
	const view = viewOfPath(usePathname());
	return view ? <SystemScreen view={view} /> : children;
}
