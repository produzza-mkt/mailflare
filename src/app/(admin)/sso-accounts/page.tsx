"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link2, Users } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, Input, Label, List, ListRow, Panel } from "@/design-system";
import { SectionRowSkeleton } from "@/components/page-skeletons";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { saveAdminOidcDraft, takeAdminOidcDraft } from "@/components/settings/admin-oidc-draft";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { useCurrentUser } from "@/hooks/use-current-user";
import { authErrorText } from "@/lib/auth/error-messages";
import { readOidcStepUpReturn, ssoErrorKey } from "@/lib/auth/oidc/client";
import { ClientRequestError } from "@/lib/http/client-error";
import type { BindTarget } from "./types";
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
	const [target, setTarget] = useState<BindTarget | null>(null);
	const [subject, setSubject] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [confirming, setConfirming] = useState(false);
	const [linked, setLinked] = useState<string | null>(null);

	const { data, isLoading, isError, error: loadError } = useQuery({
		queryKey: ["admin-sso-accounts"],
		queryFn: loadSsoAccounts,
	});

	function openBind(account: BindTarget) {
		setTarget({ userId: account.userId, email: account.email });
		setSubject("");
		setError(null);
		setLinked(null);
	}

	function closeBind() {
		setTarget(null);
		setSubject("");
		setError(null);
	}

	// Fork: back from "Confirm with <provider>" (docs/sso-oidc.md): reopen the bind the page saved before leaving and
	// finish it with the grant. With no confirmation dialog open, a refused grant is shown in the bind dialog.
	useEffect(() => {
		const returned = readOidcStepUpReturn("admin.oidc_bind");
		if (!returned) return;
		const draft = takeAdminOidcDraft("oidc_bind");
		if (draft) {
			setTarget({ userId: draft.userId, email: draft.email });
			setSubject(draft.subject);
		}
		if ("error" in returned) return void setError(t(ssoErrorKey(returned.error)));
		if (!draft) return void setError(t("sso.error.expired"));
		void returned.claim()
			.then((stepUpToken) => bind(stepUpToken, { target: { userId: draft.userId, email: draft.email }, subject: draft.subject }))
			.catch((cause) => {
				if (cause instanceof BindError) return void setError(bindErrorText(cause, t));
				const code = cause instanceof ClientRequestError ? cause.code : undefined;
				setError(code === "expired" ? t("sso.error.expired") : authErrorText(code, t, "ssoAccounts.error.failed"));
			});
	// Runs once, on the load the provider returned to.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	async function bind(stepUpToken: string, input = target ? { target, subject } : null) {
		if (!input) return;
		try {
			await bindOidcAccount(input.target.userId, input.subject, stepUpToken);
		} catch (failure) {
			// A refused proof stays in the confirmation, which can ask again; anything else belongs to the form.
			if (failure instanceof BindError && failure.kind === "verification") throw failure;
			setError(bindErrorText(failure, t));
			return;
		}
		setLinked(input.target.email);
		closeBind();
		await qc.invalidateQueries({ queryKey: ["admin-sso-accounts"] });
	}

	const unlinked = data?.unlinked ?? [];
	const trimmed = subject.trim();

	return (
		<div className="space-y-6">
			<div>
				<h1 className="text-2xl md:text-3xl font-medium">{t("ssoAccounts.title")}</h1>
				<p className="mt-2 text-sm text-fg-muted">{t("ssoAccounts.description")}</p>
			</div>
			{linked && <Alert tone="success" role="status">{t("ssoAccounts.linked", { email: linked })}</Alert>}
			{/* A provider confirmation that came back with nothing to finish (expired, or refused before a bind was reopened). */}
			{error && !target && <Alert tone="danger" role="alert">{error}</Alert>}
			<section className="space-y-3">
				{isLoading && <SectionRowSkeleton />}
				{isError && <Alert tone="danger" role="alert">{loadError instanceof Error ? loadError.message : t("ssoAccounts.loadFailed")}</Alert>}
				{data && !data.oidcEnabled && (
					<Panel radius="2xl" padding="md" className="text-sm text-fg-muted">{t("ssoAccounts.notConfigured")}</Panel>
				)}
				{data?.oidcEnabled && unlinked.length === 0 && (
					<Panel radius="2xl" padding="md" className="text-sm text-fg-muted">{t("ssoAccounts.none")}</Panel>
				)}
				{unlinked.length > 0 && (
					<List>
						{unlinked.map((account) => (
							<ListRow key={account.userId} className="px-5 py-4">
								<span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent-tint text-accent">
									<Users className="h-5 w-5" />
								</span>
								<span className="min-w-0 flex-1">
									<span className="flex min-w-0 flex-wrap items-center gap-2">
										<strong className="truncate text-sm font-semibold text-fg">{account.email}</strong>
										{account.isPrimaryAdmin && <Badge variant="outline">{t("ssoAccounts.primaryAdmin")}</Badge>}
										{account.hasPassword === false && <Badge variant="warning">{t("ssoAccounts.noPassword")}</Badge>}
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
							<p id="sso-bind-subject-hint" className="text-xs leading-5 text-fg-muted">{t("ssoAccounts.subjectHint")}</p>
						</div>
						{error && <Alert tone="danger" role="alert">{error}</Alert>}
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
				onAuthorized={(stepUpToken) => bind(stepUpToken)}
				oidc={{ onBeforeRedirect: () => { if (target) saveAdminOidcDraft({ kind: "oidc_bind", userId: target.userId, email: target.email, subject: trimmed }); } }}
			/>
		</div>
	);
}
