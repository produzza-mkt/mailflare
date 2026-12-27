"use client";

import { useRef, useState } from "react";
import toast from "react-hot-toast";
import { Plus, Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button, Checkbox, Input, Select, Tooltip } from "@/design-system";
import { accountFieldError } from "./account-field-errors";
import { ValidatedField } from "./validated-field";
import { BULK_TEMPLATE, parseBulkAccounts } from "./bulk-accounts-utils";
import type { BulkAccountDraft, CreateAccountsTableProps } from "./types";

export const emptyAccountDraft = (domainId = ""): BulkAccountDraft => ({ id: crypto.randomUUID(), name: "", username: "", domainId, password: "", resetEmail: "" });

/** Rows of new accounts: username, password (when sign-in uses one) and personal email. */
export function CreateAccountsTable({ rows, onRowsChange, needsPassword, domains, defaultDomainId }: CreateAccountsTableProps) {
	const { t } = useLanguage();
	function downloadTemplate() {
		const url = URL.createObjectURL(new Blob([BULK_TEMPLATE], { type: "text/csv" }));
		const link = document.createElement("a");
		link.href = url;
		link.download = "accounts-template.csv";
		link.click();
		URL.revokeObjectURL(url);
	}
	const fileInput = useRef<HTMLInputElement>(null);
	/** Adds the rows of a CSV file (name, email, personal email, password) below what is already typed. */
	async function importCsv(file: File | undefined) {
		if (fileInput.current) fileInput.current.value = "";
		if (!file) return;
		const parsed = parseBulkAccounts(await file.text());
		if (!parsed.rows.length) return void toast.error(t("accounts.bulk.empty"));
		const added = parsed.rows.map((row): BulkAccountDraft => {
			const at = row.email.lastIndexOf("@");
			const host = row.email.slice(at + 1);
			return { id: crypto.randomUUID(), name: row.name, username: row.email.slice(0, at), domainId: domains.find((domain) => domain.hostname.toLowerCase() === host)?.id ?? defaultDomainId, password: row.password, resetEmail: row.personalEmail };
		});
		const kept = rows.filter((row) => row.name || row.username || row.password || row.resetEmail);
		onRowsChange([...kept, ...added]);
		if (parsed.invalid.length) toast.error(t("accounts.bulk.skipped", { count: parsed.invalid.length }));
	}
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const picked = rows.filter((row) => selected.has(row.id));
	const removePicked = () => {
		const left = rows.filter((row) => !selected.has(row.id));
		onRowsChange(left.length ? left : [emptyAccountDraft(defaultDomainId)]);
		setSelected(new Set());
	};
	const toggle = (id: string, on: boolean) => setSelected((current) => { const next = new Set(current); if (on) next.add(id); else next.delete(id); return next; });
	const update = (id: string, patch: Partial<BulkAccountDraft>) => onRowsChange(rows.map((row) => row.id === id ? { ...row, ...patch, error: undefined } : row));
	return (
		<div className="space-y-2">
			<div className="overflow-x-auto">
				<table className="w-full min-w-[520px] text-sm">
					<thead className="text-left text-xs text-neutral-500">
						<tr className="bg-surface-muted pt-1">
							<th className="w-8 py-1 pr-3 align-middle"><div className="flex items-center"><Checkbox className="h-3.5 w-3.5" aria-label={t("accounts.selectAll")} checked={picked.length === rows.length} onChange={(event) => setSelected(event.target.checked ? new Set(rows.map((row) => row.id)) : new Set())} /></div></th>
							<th className="py-1 pr-3 font-semibold">{t("common.name")}</th>
							<th className="py-1 pr-3 font-semibold">{t("auth.email")}</th>
							{needsPassword && <th className="py-1 pr-3 font-semibold">{t("auth.password")}</th>}
							<th className="py-1 pr-3 font-semibold">{t("oidc.setupCreated.personalEmail")}</th>
						</tr>
					</thead>
					<tbody className="border-b border-neutral-200">
						{rows.map((row, index) => (
							<tr key={row.id} className="border-t border-neutral-200 align-top">
								<td className="w-8 py-0.5 pr-3"><div className="flex h-8 items-center"><Checkbox className="h-3.5 w-3.5" aria-label={t("accounts.selectOne", { name: row.username || String(index + 1) })} checked={selected.has(row.id)} onChange={(event) => toggle(row.id, event.target.checked)} /></div></td>
								<td className="py-0.5 pr-3"><ValidatedField error={accountFieldError("name", row.name)}><Input className={`h-8 rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 ${accountFieldError("name", row.name) ? "text-red-600" : ""}`} aria-label={t("common.name")} placeholder="..." value={row.name} onChange={(event) => update(row.id, { name: event.target.value })} /></ValidatedField></td>
								<td className="py-0.5 pr-3"><ValidatedField error={accountFieldError("username", row.username)}><div className="flex h-8 w-full items-center"><Input aria-label={t("accounts.username")} value={row.username} onChange={(event) => update(row.id, { username: event.target.value })} placeholder={t("accounts.username")} className={`min-w-0 flex-1 h-8 rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 ${accountFieldError("username", row.username) ? "text-red-600" : ""}`} /><span className="px-1 text-sm text-neutral-500">@</span><Select chevronBold chevronClassName="size-3" aria-label={t("accounts.domain")} value={row.domainId || defaultDomainId} onChange={(event) => update(row.id, { domainId: event.target.value })} containerClassName="h-8 min-w-0 max-w-[55%] shrink-0 rounded-none border-0 bg-transparent px-0 shadow-none" className="bg-transparent px-0 text-sm">{domains.map((domain) => <option key={domain.id} value={domain.id}>{domain.hostname}</option>)}</Select></div></ValidatedField>{row.error && <p role="alert" className="pt-0.5 text-xs text-red-600">{row.error}</p>}</td>
								{needsPassword && <td className="py-0.5 pr-3"><ValidatedField error={accountFieldError("password", row.password)}><Input className={`h-8 rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 ${accountFieldError("password", row.password) ? "text-red-600" : ""}`} type="password" aria-label={t("auth.password")} placeholder="..." value={row.password} onChange={(event) => update(row.id, { password: event.target.value })} /></ValidatedField></td>}
								<td className="py-0.5 pr-3"><ValidatedField error={accountFieldError("email", row.resetEmail)}><Input className={`h-8 rounded-none border-0 bg-transparent px-0 shadow-none focus-visible:ring-0 ${accountFieldError("email", row.resetEmail) ? "text-red-600" : ""}`} type="email" aria-label={t("oidc.setupCreated.personalEmail")} placeholder="..." value={row.resetEmail} onChange={(event) => update(row.id, { resetEmail: event.target.value })} /></ValidatedField></td>
							</tr>
						))}
					</tbody>
				</table>
			</div>
			<div className="flex items-center justify-between gap-4"><div>{picked.length > 0 && <Button type="button" variant="ghost" size="sm" className="text-red-600 hover:bg-transparent hover:text-red-700 h-6" onClick={removePicked}><Trash2 className="h-4 w-4" />{t("accounts.bulkRemoveSelected")}</Button>}</div><div className="flex items-center justify-end gap-2"><Button type="button" variant="ghost" size="sm" className="justify-end text-blue-600 hover:bg-transparent hover:text-blue-700 h-6" onClick={() => onRowsChange([...rows, emptyAccountDraft(defaultDomainId)])}><Plus className="h-4 w-4" /> {t("accounts.bulkAddRow")}</Button><Input ref={fileInput} type="file" accept=".csv,text/csv,text/plain" className="hidden" aria-label={t("accounts.bulkImportCsv")} onChange={(event) => void importCsv(event.target.files?.[0])} /><span className="flex items-center"><Tooltip label={t(needsPassword ? "accounts.bulkImportCsvHint" : "accounts.bulkImportCsvHintOptional")}><Button type="button" variant="ghost" size="sm" className="text-blue-600 hover:bg-transparent hover:text-blue-700 h-6 pr-0.5" onClick={() => fileInput.current?.click()}>{t("accounts.bulkImportCsv")}</Button></Tooltip><Tooltip label={t("accounts.bulkTemplateHint")}><Button type="button" variant="ghost" size="sm" className="pl-0.5 text-blue-600 hover:bg-transparent hover:text-blue-700 h-6" onClick={downloadTemplate}>{t("accounts.bulkTemplate")}</Button></Tooltip></span></div></div>
		</div>
	);
}
