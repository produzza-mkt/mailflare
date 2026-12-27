"use client";

import { Plus, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Switch } from "@/design-system";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import type { AccountAliasesProps } from "./types";

export function AccountAliases({ domains, domainId, username, useAllDomains, onUseAllDomainsChange, aliases, onAliasesChange, showAliases = true }: AccountAliasesProps) {
	const { t } = useLanguage();
	const availableDomains = domains.filter((domain) => domain.status === "active");
	const addAlias = () => onAliasesChange([
		...aliases,
		{ id: crypto.randomUUID(), localPart: username.trim(), domainId: (availableDomains.find((domain) => domain.id !== domainId) ?? availableDomains[0]).id },
	]);
	return (
		<div className="space-y-4 border-t border-neutral-100 pt-4">
			<div className="flex items-center justify-between gap-3">
				<div className="min-w-0">
					<Label htmlFor="account-use-all-domains" className="block text-sm font-medium">{t("aliases.useAll")}</Label>
					<p className="mt-0.5 text-xs text-neutral-500">{t("aliases.useAllHint")}</p>
				</div>
				<Switch id="account-use-all-domains" size="sm" checked={useAllDomains} onCheckedChange={onUseAllDomainsChange} aria-label={t("aliases.useAll")} />
			</div>
			{!showAliases ? null : aliases.length === 0 ? (
				<Button type="button" variant="ghost" size="sm" className="-ml-2 justify-start text-blue-600 hover:bg-transparent hover:text-blue-700" disabled={!availableDomains.length} onClick={addAlias}>
					<Plus className="h-4 w-4" /> {t("aliases.add")}
				</Button>
			) : (
			<div className="space-y-3">
				{aliases.map((alias, index) => (
					<div key={alias.id} className="flex items-center gap-2">
						<div className="flex min-w-0 flex-1 items-center gap-1 rounded-md border border-neutral-200 bg-white">
							<Input
								aria-label={t("aliases.usernameLabel", { n: index + 1 })}
								value={alias.localPart}
								onChange={(event) => onAliasesChange(aliases.map((item) => item.id === alias.id ? { ...item, localPart: event.target.value } : item))}
								placeholder={t("accounts.username")}
								className="min-w-0 flex-1 rounded-none border-0 shadow-none"
								pattern="[a-zA-Z0-9._%+\-]+"
								maxLength={64}
								required
							/>
							<span className="text-sm text-neutral-500">@</span>
							<Select
								aria-label={t("aliases.domainLabel", { n: index + 1 })}
								value={alias.domainId}
								onChange={(event) => onAliasesChange(aliases.map((item) => item.id === alias.id ? { ...item, domainId: event.target.value } : item))}
								containerClassName="min-w-0 flex-1 self-stretch rounded-none border-0 px-0"
								className="min-w-0 bg-transparent px-2 text-sm"
								required
							>
								{availableDomains.map((domain) => <option key={domain.id} value={domain.id}>{domain.hostname}</option>)}
							</Select>
						</div>
						<Button type="button" variant="ghost" size="sm" className="h-10 w-10 shrink-0 p-0" aria-label={t("aliases.remove", { n: index + 1 })} onClick={() => onAliasesChange(aliases.filter((item) => item.id !== alias.id))}>
							<Trash2 className="h-4 w-4" />
						</Button>
					</div>
				))}
				<Button type="button" variant="ghost" size="sm" className="-ml-2 justify-start text-blue-600 hover:bg-transparent hover:text-blue-700" disabled={!availableDomains.length} onClick={addAlias}>
					<Plus className="h-4 w-4" /> {t("aliases.add")}
				</Button>
			</div>
			)}
		</div>
	);
}
