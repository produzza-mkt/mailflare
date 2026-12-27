"use client";

import toast from "react-hot-toast";
import { useLanguage } from "@/components/language-provider";
import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/design-system";
import { linksAsText, type SetupLinkRow } from "./sso-setup-utils";

/** The setup links just created, for the admin to copy and pass on. */
export function SsoLinksDialog({ links, label, onClose }: { links: SetupLinkRow[]; label: string; onClose: () => void }) {
	const { t } = useLanguage();
	async function copy(text: string) {
		const ok = await navigator.clipboard.writeText(text).then(() => true, () => false);
		toast[ok ? "success" : "error"](t(ok ? "oidc.admin.copied" : "oidc.admin.copyFailed"));
	}
	return (
		<Dialog open={links.length > 0} onOpenChange={(open) => { if (!open) onClose(); }}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{t("oidc.admin.linksTitle")}</DialogTitle>
					<DialogDescription>{t("oidc.admin.linksNote", { days: 7, label })}</DialogDescription>
				</DialogHeader>
				<ul className="space-y-2">
					{links.map((row) => (
						<li key={row.userId} className="flex items-center gap-2 text-sm">
							<span className="min-w-0 flex-1 truncate">{row.email}</span>
							<Button size="sm" variant="ghost" onClick={() => void copy(row.link)}>{t("oidc.admin.copy")}</Button>
						</li>
					))}
				</ul>
				<div className="mt-4 flex justify-end">
					<Button variant="outline" onClick={() => void copy(linksAsText(links))}>{t("oidc.admin.copyAll")}</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
