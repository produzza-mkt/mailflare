"use client";

import Link from "next/link";
import { useQuery } from "@tanstack/react-query";
import { fetchSystem } from "@/app/(admin)/updates/utils";
import { viewCounts } from "@/app/(admin)/updates/updates-menu";
import { ChevronRight, RefreshCw } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Panel } from "@/design-system";

/** Full-width notice that something can be updated; opens the Updates page. Primary admin only. */
export function AdminUpdateBanner() {
	const { t } = useLanguage();
	const { data } = useQuery({ queryKey: ["admin-system"], queryFn: fetchSystem });
	const count = viewCounts(data).system;
	if (!data || !count) return null;
	const target = data.system.update?.available;

	return (
		<Link href="/updates" className="lg:col-span-2">
			<Panel className="flex items-center gap-4 transition-colors hover:bg-accent-tint">
				<RefreshCw className="h-5 w-5 shrink-0 text-accent" />
				<p className="min-w-0 flex-1 text-sm font-medium text-fg">
					{target ? t("update.available", { target, current: data.system.version }) : `${t("update.extensions")} (${count})`}
				</p>
				<ChevronRight className="h-4 w-4 shrink-0 text-fg-muted" />
			</Panel>
		</Link>
	);
}
