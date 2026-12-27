"use client";

import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Ban, Cloud, Mail, MoreVertical, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import type { AccountsActionsMenuProps } from "./accounts-table-types";

export function AccountsActionsMenu({ selectedCount, sso = false, onDisableSelected, onDeleteSelected, onSsoEmail, onSsoLinks }: AccountsActionsMenuProps) {
	const { t } = useLanguage();
	const itemClass = "flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 outline-none hover:bg-neutral-100 focus:bg-neutral-100 data-[disabled]:pointer-events-none data-[disabled]:opacity-50";
	return <DropdownMenu.Root>
		<DropdownMenu.Trigger asChild><Button variant="ghost" size="sm" className="h-10 w-10 rounded-lg bg-neutral-100 p-0 text-neutral-800 hover:bg-neutral-200" aria-label={t("accounts.moreActions")}><MoreVertical className="h-5 w-5 [&_path]:stroke-[16]" /></Button></DropdownMenu.Trigger>
		<DropdownMenu.Portal><DropdownMenu.Content align="end" sideOffset={6} className="z-50 min-w-48 rounded-lg border border-neutral-200 bg-white p-1 text-sm normal-case shadow-lg">
			{sso && <>
				<DropdownMenu.Item disabled={!selectedCount} onSelect={onSsoEmail} className={itemClass}><Mail className="h-4 w-4" />{t("oidc.admin.sendEmail")}</DropdownMenu.Item>
				<DropdownMenu.Item disabled={!selectedCount} onSelect={onSsoLinks} className={itemClass}><Cloud className="h-4 w-4" />{t("oidc.admin.createLink")}</DropdownMenu.Item>
				<DropdownMenu.Separator className="my-1 h-px bg-neutral-100" />
			</>}
			<DropdownMenu.Item disabled={!selectedCount} onSelect={onDisableSelected} className={itemClass}><Ban className="h-4 w-4" />{t("accounts.disableSelected")}</DropdownMenu.Item>
			<DropdownMenu.Item disabled={!selectedCount} onSelect={onDeleteSelected} className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-red-600 outline-none hover:bg-red-50 focus:bg-red-50 data-[disabled]:pointer-events-none data-[disabled]:opacity-50"><Trash2 className="h-4 w-4" />{t("accounts.deleteSelected")}</DropdownMenu.Item>
		</DropdownMenu.Content></DropdownMenu.Portal>
	</DropdownMenu.Root>;
}
