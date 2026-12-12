"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { AlertTriangle, Copy } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button, Checkbox, Input, Label, Panel } from "@/design-system";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { saveAdminOidcDraft, takeAdminOidcDraft } from "@/components/settings/admin-oidc-draft";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { authErrorText } from "@/lib/auth/error-messages";
import { readOidcStepUpReturn, ssoErrorKey } from "@/lib/auth/oidc/client";
import { ClientRequestError } from "@/lib/http/client-error";
import { IMPORT_SCOPES, type ImportScope } from "@/lib/import-api/scopes";
import type { IssuedImportCredential } from "./types";
import { importScopeOptions, importCredentialNeedsStepUp, loadImportApiEnabled, requestImportCredential } from "./utils";

/**
 * Fork (docs/import-api.md): the primary admin issues a credential for the operator import API. The secret is shown
 * once. The `accounts` scope asks for a step-up (`admin.import_credential`, rc2 F1).
 */
export default function ImportCredentialsPage() {
	const { t } = useLanguage();
	const { status } = useSecurityStatus();
	const [name, setName] = useState("");
	const [scopes, setScopes] = useState<ImportScope[]>([]);
	const [issuing, setIssuing] = useState(false);
	const [confirming, setConfirming] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [issued, setIssued] = useState<IssuedImportCredential | null>(null);
	const [copied, setCopied] = useState(false);

	const { data: enabled } = useQuery({ queryKey: ["admin-import-api-enabled"], queryFn: loadImportApiEnabled });

	// Fork: back from "Confirm with <provider>" (docs/sso-oidc.md): issue the credential the page saved before leaving.
	// With no confirmation dialog open, a refused grant is shown on the form.
	useEffect(() => {
		const returned = readOidcStepUpReturn("admin.import_credential");
		if (!returned) return;
		const draft = takeAdminOidcDraft("import_credential");
		const draftScopes = (draft?.scopes ?? []).filter((scope): scope is ImportScope => (IMPORT_SCOPES as readonly string[]).includes(scope));
		if (draft) {
			setName(draft.name);
			setScopes(draftScopes);
		}
		if ("error" in returned) return void setError(t(ssoErrorKey(returned.error)));
		if (!draft || draftScopes.length === 0) return void setError(t("sso.error.expired"));
		void returned.claim()
			.then((stepUpToken) => issue(stepUpToken, { name: draft.name, scopes: draftScopes }))
			.catch((cause) => {
				const code = cause instanceof ClientRequestError ? cause.code : undefined;
				setError(code === "expired" ? t("sso.error.expired") : authErrorText(code, t, "importCredentials.issueFailed"));
			});
	// Runs once, on the load the provider returned to.
	// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	async function issue(stepUpToken?: string, input = { name, scopes }) {
		setIssuing(true);
		setError(null);
		try {
			setIssued(await requestImportCredential(input, stepUpToken));
			setCopied(false);
			setName("");
			setScopes([]);
		} catch (failure) {
			// A refused proof stays in the confirmation, which can ask again; anything else belongs to the form.
			if (stepUpToken && failure instanceof ClientRequestError && failure.code) throw failure;
			setError(failure instanceof Error ? failure.message : t("importCredentials.issueFailed"));
		} finally {
			setIssuing(false);
		}
	}

	const needsStepUp = importCredentialNeedsStepUp(scopes);
	const canIssue = !!name.trim() && scopes.length > 0 && !issuing;

	return (
		<div className="space-y-6">
			<div>
				<h1 className="text-2xl md:text-3xl font-medium">{t("importCredentials.title")}</h1>
				<p className="mt-2 text-sm text-fg-muted">{t("importCredentials.description")}</p>
			</div>
			{enabled === false && (
				<Alert tone="warning" role="status">{t("importCredentials.apiDisabled")}</Alert>
			)}
			{issued ? (
				<section aria-labelledby="import-credential-issued" className="space-y-3 rounded-3xl border border-line bg-accent-surface p-6">
					<h2 id="import-credential-issued" className="text-base font-semibold text-fg">{t("importCredentials.issuedTitle", { name: issued.credential.name })}</h2>
					<Alert tone="warning" role="alert" className="flex items-start gap-2">
						<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
						{t("importCredentials.shownOnce")}
					</Alert>
					<code className="block break-all rounded bg-surface p-2 text-xs">{issued.secret}</code>
					<p className="text-xs text-fg-muted">{t("importCredentials.issuedScopes", { scopes: issued.credential.scopes.join(", "), expiresAt: new Date(issued.credential.expiresAt).toLocaleString() })}</p>
					<div className="flex gap-2">
						<Button type="button" size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(issued.secret).then(() => setCopied(true))}>
							<Copy className="h-4 w-4" />
							{t("importCredentials.copy")}
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => { setIssued(null); setCopied(false); }}>{t("common.done")}</Button>
					</div>
					<p aria-live="polite" className="text-xs text-fg-muted">{copied ? t("common.copied") : ""}</p>
				</section>
			) : (
				<Panel asChild className="space-y-5">
				<form
					onSubmit={(event) => {
						event.preventDefault();
						if (!canIssue) return;
						if (needsStepUp) setConfirming(true);
						else void issue();
					}}
				>
					<div className="space-y-2">
						<Label htmlFor="import-credential-name">{t("importCredentials.name")}</Label>
						<Input id="import-credential-name" value={name} onChange={(event) => setName(event.target.value)} maxLength={100} required />
					</div>
					<fieldset className="space-y-2">
						<legend className="text-sm font-medium">{t("importCredentials.scopes")}</legend>
						{importScopeOptions().map((scope) => (
							<label key={scope.value} className="flex items-start gap-3 text-sm">
								<Checkbox
									checked={scopes.includes(scope.value)}
									className="mt-1"
									onChange={(event) =>
										setScopes((current) => (event.target.checked ? [...current, scope.value] : current.filter((item) => item !== scope.value)))
									}
								/>
								<span><strong>{scope.value}</strong><span className="block text-fg-muted">{t(scope.descriptionKey)}</span></span>
							</label>
						))}
					</fieldset>
					{needsStepUp && <p className="text-xs leading-5 text-fg-muted">{t("importCredentials.stepUpHint")}</p>}
					{error && <Alert tone="danger" role="alert">{error}</Alert>}
					<Button type="submit" disabled={!canIssue}>{issuing ? t("importCredentials.issuing") : t("importCredentials.issue")}</Button>
				</form>
				</Panel>
			)}
			<StepUpDialog
				open={confirming}
				hasPassword={status?.passwordSet ?? false}
				hasPasskey={(status?.passkeys.length ?? 0) > 0}
				requireSecondFactor={status?.requireSecondFactor ?? false}
				totpEnabled={status?.totpEnabled ?? false}
				action="admin.import_credential"
				onOpenChange={setConfirming}
				onAuthorized={(stepUpToken) => issue(stepUpToken)}
				oidc={{ onBeforeRedirect: () => saveAdminOidcDraft({ kind: "import_credential", name: name.trim(), scopes }) }}
			/>
		</div>
	);
}
