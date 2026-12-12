"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link2, Users } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { List, ListRow } from "@/components/ui/list";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { useCurrentUser } from "@/hooks/use-current-user";
import type { UncoveredAccount } from "./types";
import { BindError, OIDC_SUBJECT_MAX_LENGTH, bindErrorText, bindOidcAccount, loadSsoAccounts } from "./utils";

/**
 * Fork (rc2 L3/P6): accounts with no single sign-on identity, and the primary admin's pre-binding of one of them to
 * the subject the provider gives that person (`POST /api/admin/oidc/accounts`, action `bind`, step-up
 * `admin.oidc_bind` bound to the account).
 */
export default function SsoAccountsPage() {
	const { t } = useLanguage();
	const qc = useQueryClient();
	const user = useCurrentUser();
	const { status } = useSecurityStatus();
	const [target, setTarget] = useState<UncoveredAccount | null>(null);
	const [subject, setSubject] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [linked, setLinked] = useState<string | null>(null);

	const { data, isLoading, isError, error: loadError } = useQuery({
		queryKey: ["admin-sso-accounts"],
		queryFn: loadSsoAccounts,
	});

	function openBind(account: UncoveredAccount) {
		setTarget(account);
		setSubject("");
		setError(null);
		setLinked(null);
	}

	function closeBind() {
		setTarget(null);
		setSubject("");
		setError(null);
	}

	async function bind(stepUpToken: string) {
		if (!target) return;
		try {
			await bindOidcAccount(target.userId, subject, stepUpToken);
		} catch (failure) {
			// A refused proof stays in the confirmation, which can ask again; anything else belongs to the form.
			if (failure instanceof BindError && failure.kind === "verification") throw failure;
			setError(bindErrorText(failure, t));
			return;
		}
		setLinked(target.email);
		closeBind();
		await qc.invalidateQueries({ queryKey: ["admin-sso-accounts"] });
	}

	const unlinked = data?.unlinked ?? [];
	const trimmed = subject.trim();

	return (
		<div className="space-y-6">
			<div>
				<h1 className="text-2xl md:text-3xl font-medium">{t("ssoAccounts.title")}</h1>
				<p className="mt-2 text-sm text-neutral-500">{t("ssoAccounts.description")}</p>
			</div>
			{linked && <p role="status" className="rounded-2xl bg-green-50 px-5 py-4 text-sm text-green-800">{t("ssoAccounts.linked", { email: linked })}</p>}
			<section className="space-y-3">
				{isLoading && <SectionRowSkeleton />}
				{isError && <p role="alert" className="text-sm text-red-600">{loadError instanceof Error ? loadError.message : t("ssoAccounts.loadFailed")}</p>}
				{data && !data.oidcEnabled && (
					<p className="rounded-2xl bg-white px-5 py-4 text-sm text-neutral-500">{t("ssoAccounts.notConfigured")}</p>
				)}
				{data?.oidcEnabled && unlinked.length === 0 && (
					<p className="rounded-2xl bg-white px-5 py-4 text-sm text-neutral-500">{t("ssoAccounts.none")}</p>
				)}
				{unlinked.length > 0 && (
					<List>
						{unlinked.map((account) => (
							<ListRow key={account.userId} className="px-5 py-4">
								<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-blue-100 text-blue-700">
									<Users className="h-5 w-5" />
								</span>
								<span className="min-w-0 flex-1">
									<span className="flex min-w-0 flex-wrap items-center gap-2">
										<strong className="truncate text-sm font-semibold text-neutral-900">{account.email}</strong>
										{account.isPrimaryAdmin && <Badge variant="outline">{t("ssoAccounts.primaryAdmin")}</Badge>}
									</span>
								</span>
								{user?.isPrimaryAdmin && (
									<Button type="button" size="sm" variant="outline" onClick={() => openBind(account)} aria-label={t("ssoAccounts.bindFor", { email: account.email })}>
										<Link2 className="h-4 w-4" />
										{t("ssoAccounts.bind")}
									</Button>
								)}
							</ListRow>
						))}
					</List>
				)}
			</section>
			<Dialog open={target !== null} onOpenChange={(open) => { if (!open && !confirming) closeBind(); }}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("ssoAccounts.bindTitle")}</DialogTitle>
						<DialogDescription>{t("ssoAccounts.bindDescription", { email: target?.email ?? "" })}</DialogDescription>
					</DialogHeader>
					<form
						className="space-y-4"
						onSubmit={(event) => {
							event.preventDefault();
							if (!trimmed) return;
							setError(null);
							setConfirming(true);
						}}
					>
						<div className="space-y-2">
							<Label htmlFor="sso-bind-subject">{t("ssoAccounts.subject")}</Label>
							<Input
								id="sso-bind-subject"
								value={subject}
								onChange={(event) => setSubject(event.target.value)}
								maxLength={OIDC_SUBJECT_MAX_LENGTH}
								autoComplete="off"
								spellCheck={false}
								aria-describedby="sso-bind-subject-hint"
								aria-invalid={error ? true : undefined}
								required
								autoFocus
							/>
							<p id="sso-bind-subject-hint" className="text-xs leading-5 text-neutral-500">{t("ssoAccounts.subjectHint")}</p>
						</div>
						{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
						<div className="flex gap-2">
							<Button type="submit" disabled={!trimmed || confirming}>{t("ssoAccounts.bindConfirm")}</Button>
							<Button type="button" variant="ghost" onClick={closeBind} disabled={confirming}>{t("common.cancel")}</Button>
						</div>
					</form>
				</DialogContent>
			</Dialog>
			<StepUpDialog
				open={confirming}
				hasPassword={status?.passwordSet ?? false}
				hasPasskey={(status?.passkeys.length ?? 0) > 0}
				requireSecondFactor={status?.requireSecondFactor ?? false}
				totpEnabled={status?.totpEnabled ?? false}
				action="admin.oidc_bind"
				targetUserId={target?.userId}
				onOpenChange={setConfirming}
				onAuthorized={bind}
			/>
		</div>
	);
}
