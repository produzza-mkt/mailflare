"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { ArrowRight, HelpCircle, More01 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { useDismissible } from "@/components/use-dismissible";
import { headerButtonClass } from "@/components/page-header-utils";
import { AppIcon, ToolbarButton } from "@/design-system";
import type { MenuApp } from "@/lib/apps/availability-utils";
import type { TranslationKey } from "@/lib/i18n/types";
import { builtApps } from "@/plugins/generated-apps";
import { useVisibleApps } from "@/plugins/use-visible-apps";
import type { AppsMenuProps } from "./mailbox-selector-types";

/** The apps of this build, shown until the installation says which of them this account can open. */
const FIRST_APPS: MenuApp[] = builtApps.map(({ id, href, labelKey, name, icon, menu, order }) => ({ id, href, labelKey: labelKey ?? name, icon, menu, order }));

export function AppsMenu({ user }: AppsMenuProps) {
	const { t } = useLanguage();
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	useDismissible(open, () => setOpen(false), ref);

	const visible = useVisibleApps(user?.id);
	// Every app registers its own entry (link, name, icon, order in its package.json), and the installation sends the
	// ones that are on for this account. Until that answer arrives the menu shows the apps of this build that the account's own switches allow.
	const items: MenuApp[] = visible ?? FIRST_APPS.filter((app) => { const account = builtApps.find((built) => built.id === app.id)?.account; return !account || user?.[account] !== false; });

	return (
		<div ref={ref} className="relative">
			<ToolbarButton label={t("account.openApps")} icon={<Icon size={20} />} className={headerButtonClass} onClick={() => setOpen((value) => !value)} aria-expanded={open} />
			{open && (
				<div className="absolute right-0 top-12 z-90 w-80 max-w-[calc(100vw-2rem)] rounded-2xl border border-line bg-surface p-2 shadow-2xl">
					<div className="grid grid-cols-3 gap-2">
						{items.filter((app) => app.menu).map(({ href, labelKey, icon }) => (
							<Link
								key={href}
								href={href}
								onClick={() => setOpen(false)}
								className="flex flex-col items-center rounded-xl px-1 pt-3 pb-5 text-center text-xs font-medium text-fg-body hover:bg-surface-muted"
							>
								<AppIcon src={icon} className="size-12" />
								{t(labelKey as TranslationKey)}
							</Link>
						))}
					</div>
					<hr className="my-2 border-line" />
					<a
						href="https://github.com/coworkinc/mailflare/discussions"
						target="_blank"
						rel="noopener noreferrer"
						onClick={() => setOpen(false)}
						className="flex items-center gap-3 rounded-xl px-3 py-2 text-sm font-medium text-fg-body hover:bg-surface-muted"
					>
						<HelpCircle size={18} className="text-fg-secondary" />
						{t("account.support")}
						<ArrowRight size={16} aria-hidden="true" className="ml-auto text-fg-muted rtl:rotate-180" />
					</a>
				</div>
			)}
		</div>
	);
}


function Icon({ size = 21 }) {
	return <svg viewBox="0 0 256 256" height={size} width={size} fill="currentColor">
  <path
    d="M76,60A16,16,0,1,1,60,44,16,16,0,0,1,76,60Zm52-16a16,16,0,1,0,16,16A16,16,0,0,0,128,44Zm68,32a16,16,0,1,0-16-16A16,16,0,0,0,196,76ZM60,112a16,16,0,1,0,16,16A16,16,0,0,0,60,112Zm68,0a16,16,0,1,0,16,16A16,16,0,0,0,128,112Zm68,0a16,16,0,1,0,16,16A16,16,0,0,0,196,112ZM60,180a16,16,0,1,0,16,16A16,16,0,0,0,60,180Zm68,0a16,16,0,1,0,16,16A16,16,0,0,0,128,180Zm68,0a16,16,0,1,0,16,16A16,16,0,0,0,196,180Z"
    stroke="currentColor"
    stroke-width="8"
  />
</svg>
}