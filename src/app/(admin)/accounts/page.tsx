"use client";

import { useEffect, useState } from "react";
import toast from "react-hot-toast";
import { ArrowLeft, ArrowRight, Plus } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch, PageHeader } from "@/design-system";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { authFetch } from "@/lib/auth/client";
import { LicenseRequiredOverlay } from "@/components/license-required-overlay";
import { useCurrentUser } from "@/hooks/use-current-user";
import { defaultTranslator } from "@/lib/i18n/utils";
import { accountFieldError } from "./account-field-errors";
import { ValidatedField } from "./validated-field";
import { AccountAliases } from "./account-aliases";
import { CreateAccountsTable, emptyAccountDraft } from "./create-accounts-table";
import { AccountsTable } from "./accounts-table";
import { AccountsActionsMenu } from "./accounts-actions-menu";
import { DeleteAccountsDialog } from "./delete-accounts-dialog";
import { SsoLinksDialog } from "./sso-links-dialog";
import { countResults, type SetupEmailResult, type SetupLinkRow, type SsoInfo } from "./sso-setup-utils";
import type { Account, AccountAliasDraft, AccountResponse, BulkAccountDraft, Domain } from "./types";

async function fetchAccounts(): Promise<AccountResponse> {
	const response = await authFetch("/api/accounts");
	const data = (await response.json()) as AccountResponse;
	if (!response.ok) throw new Error(data.error ?? defaultTranslator("accounts.loadFailed"));
	return data;
}

export default function AccountsPage() {
	const { t } = useLanguage();
	const currentUser = useCurrentUser();
	const canManage = !!currentUser && (currentUser.isPrimaryAdmin || currentUser.canManageUsers);
	const canChooseRole = !!currentUser?.isPrimaryAdmin;
	const [accounts, setAccounts] = useState<Account[]>([]);
	const [domains, setDomains] = useState<Domain[]>([]);
	const [username, setUsername] = useState("");
	const [domainId, setDomainId] = useState("");
	const [role, setRole] = useState<"admin" | "user">("user");
	const [password, setPassword] = useState("");
	const [resetEmail, setResetEmail] = useState("");
	const [sendEmail, setSendEmail] = useState(true);
	// Password sign-in is off and single sign-on is on: no password is asked, a setup link is sent or handed over instead.
	const [ssoSetup, setSsoSetup] = useState(false);
	// Single sign-on is on: who has linked it. Read apart from the account list, so it needs no license.
	const [sso, setSso] = useState<SsoInfo | null>(null);
	const [ssoLinks, setSsoLinks] = useState<SetupLinkRow[]>([]);
	const [useAllDomains, setUseAllDomains] = useState(false);
	const [aliases, setAliases] = useState<AccountAliasDraft[]>([]);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);
	const [createOpen, setCreateOpen] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [seats, setSeats] = useState<AccountResponse["seats"] | null>(null);
	const [teamRequired, setTeamRequired] = useState(false);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [bulkMode, setBulkMode] = useState(false);
	const [rows, setRows] = useState<BulkAccountDraft[]>(() => [emptyAccountDraft()]);
	const [restoringId, setRestoringId] = useState<string | null>(null);

	async function loadAccounts() {
		const data = await fetchAccounts();
		setAccounts(data.accounts ?? []);
		setSeats(data.seats ?? null);
	}

	useEffect(() => {
		fetchAccounts().then(async (list) => {
			setAccounts(list.accounts ?? []);
			setSeats(list.seats ?? null);
			setSsoSetup(!!list.ssoSetup);
			const response = await authFetch("/api/domains");
			const data = (await response.json()) as { domains?: Domain[]; error?: string };
			if (!response.ok) throw new Error(data.error ?? t("accounts.domainsFailed"));
			setDomains(data.domains ?? []);
			setDomainId(data.domains?.[0]?.id ?? "");
		}).catch((error) => {
			const text = error instanceof Error ? error.message : t("accounts.loadFailed");
			setTeamRequired(/(pro|team) license/i.test(text) && !/seats/i.test(text));
			setMessage(text);
		}).finally(() => setLoading(false));
	}, []);

	useEffect(() => {
		authFetch("/api/admin/sso-setup")
			.then(async (response) => {
				const data = (await response.json()) as { enabled?: boolean; label?: string; passwordLoginEnabled?: boolean; linkedUserIds?: string[] };
				setSso(response.ok && data.enabled ? { label: data.label ?? "SSO", linkedUserIds: new Set(data.linkedUserIds ?? []), passwordLoginEnabled: data.passwordLoginEnabled !== false } : null);
			})
			.catch(() => setSso(null));
	}, []);

	/** Sends the setup link by email, or creates the links to copy, for the selected accounts. */
	async function setupSelected(mode: "email" | "link") {
		const response = await authFetch("/api/admin/sso-setup", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ userIds: Array.from(selected), mode }),
		});
		const data = (await response.json().catch(() => ({}))) as { error?: string; results?: SetupEmailResult[]; links?: SetupLinkRow[] };
		if (!response.ok) {
			toast.error(data.error ?? t("oidc.admin.failed"));
			return;
		}
		if (mode === "link") {
			setSsoLinks(data.links ?? []);
			return;
		}
		const counts = countResults(data.results ?? []);
		if (counts.sent) toast.success(t("oidc.admin.sent", { count: counts.sent }));
		if (counts.no_recovery_email) toast.error(t("oidc.admin.noRecoveryEmail", { count: counts.no_recovery_email }));
		if (counts.no_sender) toast.error(t("oidc.admin.noSender"));
		if (counts.failed) toast.error(t("oidc.admin.failedCount", { count: counts.failed }));
	}

	/** Disables the selected accounts that are still enabled, one request each. */
	async function disableSelected() {
		const targets = accounts.filter((account) => selected.has(account.id) && !account.disabled && !account.deletedAt);
		if (!targets.length) {
			toast.error(t("accounts.disableNone"));
			return;
		}
		let failed = 0;
		for (const account of targets) {
			const response = await authFetch(`/api/accounts/${account.id}`, {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ name: account.name, role: account.role, disabled: true, canManageMailboxes: !!account.canManageMailboxes }),
			});
			if (!response.ok) failed += 1;
		}
		if (targets.length - failed) toast.success(t("accounts.disabledCount", { count: targets.length - failed }));
		if (failed) toast.error(t("accounts.disableFailed", { count: failed }));
		setSelected(new Set());
		await loadAccounts();
	}

	/** Moves what is typed between the single form and the first table row, so nothing is lost either way. */
	function switchMode(toBulk: boolean) {
		if (toBulk) {
			if (username || password || resetEmail) setRows((current) => [{ ...current[0], username, domainId, password, resetEmail, error: undefined }, ...current.slice(1)]);
		} else {
			const first = rows[0];
			if (first && (first.username || first.password || first.resetEmail)) { setUsername(first.username); if (first.domainId) setDomainId(first.domainId); setPassword(first.password); setResetEmail(first.resetEmail); }
		}
		setMessage(null);
		setBulkMode(toBulk);
	}

	async function createBulk() {
		const filled = rows.filter((row) => row.name.trim() || row.username.trim() || row.password || row.resetEmail.trim());
		if (!filled.length) return setMessage(t("accounts.checkDetails"));
		setSaving(true);
		setMessage(null);
		const failed: BulkAccountDraft[] = [];
		const links: SetupLinkRow[] = [];
		let created = 0;
		for (const row of filled) {
			const missing = !row.username.trim() || (!ssoSetup && !sendEmail && row.password.length < 8) || (!ssoSetup && sendEmail && !row.resetEmail.trim());
			if (missing) { failed.push({ ...row, error: t("accounts.bulkRowInvalid") }); continue; }
			try {
				const response = await authFetch("/api/accounts", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ name: row.name.trim() || undefined, username: row.username.trim(), domainId: row.domainId || domainId, ...(ssoSetup || sendEmail ? {} : { password: row.password }), resetEmail: row.resetEmail.trim() || undefined, sendSetupEmail: sendEmail, role, useAllDomains, aliases: [] }),
				});
				const data = (await response.json()) as AccountResponse;
				if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : t("accounts.checkDetails"));
				created += 1;
				if (data.setup?.link && data.account) links.push({ userId: data.account.id, email: data.account.email, link: data.setup.link });
			} catch (error) {
				failed.push({ ...row, error: error instanceof Error ? error.message : t("accounts.createFailed") });
			}
		}
		if (created) { toast.success(t("accounts.bulkCreated", { count: created })); await loadAccounts(); }
		if (links.length) setSsoLinks(links);
		setRows(failed.length ? failed : [emptyAccountDraft(domainId)]);
		if (!failed.length) { setCreateOpen(false); setBulkMode(false); }
		setSaving(false);
	}

	async function createAccount(event: React.FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (bulkMode) return void createBulk();
		setSaving(true);
		setMessage(null);
		try {
			const response = await authFetch("/api/accounts", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ username, domainId, ...(ssoSetup || sendEmail ? {} : { password }), resetEmail: resetEmail.trim() || undefined, sendSetupEmail: sendEmail, role, useAllDomains, aliases: aliases.map(({ domainId, localPart }) => ({ domainId, localPart })) }),
			});
			const data = (await response.json()) as AccountResponse;
			if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : t("accounts.checkDetails"));
			if (data.setup?.emailed) toast.success(t("oidc.setupCreated.emailed"));
			else if (data.setup?.link) {
				const copied = await navigator.clipboard.writeText(data.setup.link).then(() => true, () => false);
				toast.success(t(copied ? "oidc.setupCreated.copied" : "oidc.setupCreated.link"));
				if (!copied) window.prompt(t("oidc.setupCreated.link"), data.setup.link);
			} else if (data.setup?.error) toast.error(t("oidc.setupCreated.failed"));
			else if (!ssoSetup && sendEmail && data.setup && !data.setup.emailed) toast.error(t("accounts.setupEmailFailed"));
			setUsername("");
			setPassword("");
			setResetEmail("");
			setSendEmail(true);
			setUseAllDomains(false);
			setAliases([]);
			setCreateOpen(false);
			await loadAccounts();
		} catch (error) {
			setMessage(error instanceof Error ? error.message : t("accounts.createFailed"));
		} finally {
			setSaving(false);
		}
	}

	async function restoreAccount(account: Account) {
		setRestoringId(account.id);
		setMessage(null);
		try {
			const response = await authFetch(`/api/accounts/${account.id}/restore`, { method: "POST" });
			const data = (await response.json()) as { error?: string };
			if (!response.ok) throw new Error(data.error ?? t("accounts.restoreFailed"));
			await loadAccounts();
		} catch (error) {
			setMessage(error instanceof Error ? error.message : t("accounts.restoreFailed"));
		} finally {
			setRestoringId(null);
		}
	}

	const looksLikeEmail = (value: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());
	const needsPassword = !ssoSetup && !sendEmail;
	const needsPersonalEmail = !ssoSetup && sendEmail;
	const rowValid = (row: { name?: string; username: string; password: string; resetEmail: string }) => !!row.username.trim() && !accountFieldError("username", row.username) && !accountFieldError("name", row.name ?? "") && (!needsPassword || row.password.length >= 8) && (needsPersonalEmail ? looksLikeEmail(row.resetEmail) : !row.resetEmail.trim() || looksLikeEmail(row.resetEmail));
	const filledRows = rows.filter((row) => row.name.trim() || row.username.trim() || row.password || row.resetEmail.trim());
	const formValid = !!domainId && (bulkMode ? filledRows.length > 0 && filledRows.every(rowValid) : rowValid({ username, password, resetEmail }));
	const seatsFull = !!seats && seats.limit !== null && seats.used >= seats.limit;

	return <div className="space-y-6">
		<PageHeader title={t("accounts.title")} description={<>{t("accounts.description")}{seats && seats.limit !== null && <span className={seatsFull ? "text-amber-700" : undefined}> {t("accounts.seatsUsed", { used: seats.used, limit: seats.limit })}{seatsFull ? ` ${t("accounts.seatsFull")}` : ""}</span>}</>} primaryAction={<>{!teamRequired && canManage && <div className="flex items-center gap-2"><Button disabled={seatsFull} onClick={() => setCreateOpen(true)}><Plus className="h-4 w-4" />{t("accounts.new")}</Button><AccountsActionsMenu selectedCount={selected.size} sso={!!sso} onDisableSelected={() => void disableSelected()} onDeleteSelected={() => setDeleteOpen(true)} onSsoEmail={() => void setupSelected("email")} onSsoLinks={() => void setupSelected("link")} /></div>}</>} />
		{message && !createOpen && <p role="alert" className="text-sm text-red-600">{message}</p>}
		<div className="relative">{teamRequired && <LicenseRequiredOverlay required="Pro or Team"><div className="min-h-48 rounded-3xl bg-white" /></LicenseRequiredOverlay>}
			<AccountsTable sso={sso} accounts={accounts} currentUserId={currentUser?.id} isPrimaryAdmin={!!currentUser?.isPrimaryAdmin} loading={loading} selected={selected} onSelectedChange={setSelected} onRestore={restoreAccount} restoringId={restoringId} />
		</div>
		<SsoLinksDialog links={ssoLinks} label={sso?.label ?? "SSO"} onClose={() => setSsoLinks([])} />
		<DeleteAccountsDialog open={deleteOpen} onOpenChange={setDeleteOpen} accounts={accounts.filter((account) => selected.has(account.id))} candidates={accounts} onDeleted={async () => { setDeleteOpen(false); setSelected(new Set()); await loadAccounts(); }} />
		<Dialog open={createOpen} onOpenChange={setCreateOpen}><DialogContent className={`flex max-h-[calc(100dvh-4rem)] ${bulkMode ? "w-[min(720px,calc(100vw-32px))]" : "w-[min(420px,calc(100vw-32px))]"} flex-col gap-0 overflow-hidden p-0`}>
			
			<form onSubmit={createAccount} className="flex min-h-0 flex-1 flex-col">
				<div className={`mx-6 mt-1 py-2 flex items-center justify-between gap-4 pr-8 ${bulkMode ? "" : "border-b border-neutral-200"}`}>{bulkMode
					? <><Button type="button" variant="ghost" size="sm" className="text-sm -ml-2 shrink-0 text-blue-600 hover:bg-transparent hover:text-blue-700" disabled={saving} onClick={() => switchMode(false)}><ArrowLeft className="h-3.5 w-3.5" />{t("common.back")}</Button><DialogTitle className="sr-only">{t("accounts.bulkCreate")}</DialogTitle></>
					: <><DialogTitle>{t("accounts.addTitle")}</DialogTitle><Button type="button" variant="ghost" size="sm" className="text-sm shrink-0 text-blue-600 hover:bg-transparent hover:text-blue-700" disabled={saving} onClick={() => switchMode(true)}>{t("accounts.bulkCreate")}<ArrowRight className="h-3.5 w-3.5" /></Button></>}</div>
				<fieldset disabled={saving} className="contents"><div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 py-4">
			{bulkMode ? (<><CreateAccountsTable rows={rows} onRowsChange={setRows} needsPassword={!ssoSetup && !sendEmail} domains={domains} defaultDomainId={domainId} /></>) : (<>
			<div className="space-y-2"><Label htmlFor="account-username">{t("auth.email")}</Label><ValidatedField error={accountFieldError("username", username)}><div className={`flex h-10 w-full overflow-hidden rounded-md border bg-white ${accountFieldError("username", username) ? "border-red-500" : "border-neutral-200"}`}><Input id="account-username" value={username} onChange={(event) => setUsername(event.target.value)} placeholder={t("accounts.username")} className={`min-w-0 flex-1 rounded-none border-0 shadow-none ${accountFieldError("username", username) ? "text-red-600" : ""}`} required /><span className="flex items-center text-sm text-neutral-500">@</span><Select aria-label={t("accounts.domain")} value={domainId} onChange={(event) => setDomainId(event.target.value)} containerClassName="min-w-0 max-w-[55%] shrink-0 rounded-none border-0 px-0" className="bg-transparent px-3 text-sm" required><option value="">{t("accounts.selectDomain")}</option>{domains.map((domain) => <option key={domain.id} value={domain.id}>{domain.hostname}</option>)}</Select></div></ValidatedField></div>
			{!ssoSetup && !sendEmail && <div className="space-y-2"><Label htmlFor="account-password">{t("auth.password")}</Label><ValidatedField error={accountFieldError("password", password)}><Input id="account-password" type="password" minLength={8} value={password} onChange={(event) => setPassword(event.target.value)} className={accountFieldError("password", password) ? "border-red-500 text-red-600" : ""} required /></ValidatedField></div>}
			<div className="space-y-2"><Label htmlFor="account-personal-email">{t("oidc.setupCreated.personalEmail")}</Label><ValidatedField error={accountFieldError("email", resetEmail)}><Input id="account-personal-email" type="email" value={resetEmail} onChange={(event) => setResetEmail(event.target.value)} className={accountFieldError("email", resetEmail) ? "border-red-500 text-red-600" : ""} required={!ssoSetup && sendEmail} /></ValidatedField>{ssoSetup && <p className="text-xs text-neutral-500">{t("oidc.setupCreated.hint")}</p>}</div>
			</>)}
			{canChooseRole && <div className="space-y-2"><Label htmlFor="account-role">{t("accounts.role")}</Label><Select id="account-role" value={role} onChange={(event) => setRole(event.target.value as "admin" | "user")} containerClassName="h-10 w-full bg-white px-0" className="px-3 text-sm"><option value="user">{t("accounts.roleUser")}</option><option value="admin">{t("accounts.roleAdmin")}</option></Select></div>}
			<div className="mt-6 flex items-center justify-between gap-3"><div className="min-w-0"><Label htmlFor="account-send-email" className="block text-sm font-medium">{t("accounts.sendEmailUser")}</Label><p className="mt-0.5 text-xs text-neutral-500">{t("accounts.sendEmailUserHint")}</p></div><Switch id="account-send-email" size="sm" checked={sendEmail} onCheckedChange={setSendEmail} aria-label={t("accounts.sendEmailUser")} /></div>

			<AccountAliases domains={domains} domainId={domainId} username={username} useAllDomains={useAllDomains} onUseAllDomainsChange={setUseAllDomains} aliases={aliases} onAliasesChange={setAliases} showAliases={!bulkMode} />
			{message && <p role="alert" className="text-sm text-red-600">{message}</p>}</div>
			<div className="px-6 pb-4"><div className="flex gap-4 bot-2"><Button type="submit" className="flex-1" disabled={saving || !formValid}>{saving ? t("accounts.creating") : bulkMode ? t("accounts.bulk.create", { count: rows.filter((row) => row.username.trim()).length }) : t("accounts.create")}</Button></div></div>
		</fieldset></form></DialogContent></Dialog>
	</div>;
}
