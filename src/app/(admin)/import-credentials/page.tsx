"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { AlertTriangle, Copy } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSecurityStatus } from "@/components/settings/security-status-store";
import { StepUpDialog } from "@/components/settings/step-up-dialog";
import { ClientRequestError } from "@/lib/http/client-error";
import type { ImportScope } from "@/lib/import-api/scopes";
import type { IssuedImportCredential } from "./types";
import { IMPORT_SCOPE_OPTIONS, importCredentialNeedsStepUp, loadImportApiEnabled, requestImportCredential } from "./utils";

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

	async function issue(stepUpToken?: string) {
		setIssuing(true);
		setError(null);
		try {
			setIssued(await requestImportCredential({ name, scopes }, stepUpToken));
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
				<p className="mt-2 text-sm text-neutral-500">{t("importCredentials.description")}</p>
			</div>
			{enabled === false && (
				<p role="status" className="rounded-2xl bg-amber-50 px-5 py-4 text-sm text-amber-800">{t("importCredentials.apiDisabled")}</p>
			)}
			{issued ? (
				<section aria-labelledby="import-credential-issued" className="space-y-3 rounded-3xl border border-blue-200 bg-blue-50 p-6">
					<h2 id="import-credential-issued" className="text-base font-semibold text-neutral-900">{t("importCredentials.issuedTitle", { name: issued.credential.name })}</h2>
					<p role="alert" className="flex items-start gap-2 text-sm text-amber-800">
						<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
						{t("importCredentials.shownOnce")}
					</p>
					<code className="block break-all rounded bg-white p-2 text-xs">{issued.secret}</code>
					<p className="text-xs text-neutral-500">{t("importCredentials.issuedScopes", { scopes: issued.credential.scopes.join(", "), expiresAt: new Date(issued.credential.expiresAt).toLocaleString() })}</p>
					<div className="flex gap-2">
						<Button type="button" size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(issued.secret).then(() => setCopied(true))}>
							<Copy className="h-4 w-4" />
							{t("importCredentials.copy")}
						</Button>
						<Button type="button" size="sm" variant="ghost" onClick={() => { setIssued(null); setCopied(false); }}>{t("common.done")}</Button>
					</div>
					<p aria-live="polite" className="text-xs text-neutral-500">{copied ? t("common.copied") : ""}</p>
				</section>
			) : (
				<form
					className="space-y-5 rounded-3xl bg-white p-6"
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
						{IMPORT_SCOPE_OPTIONS.map((scope) => (
							<label key={scope.value} className="flex items-start gap-3 text-sm">
								<Checkbox
									checked={scopes.includes(scope.value)}
									className="mt-1"
									onChange={(event) =>
										setScopes((current) => (event.target.checked ? [...current, scope.value] : current.filter((item) => item !== scope.value)))
									}
								/>
								<span><strong>{scope.value}</strong><span className="block text-neutral-500">{t(scope.descriptionKey)}</span></span>
							</label>
						))}
					</fieldset>
					{needsStepUp && <p className="text-xs leading-5 text-neutral-500">{t("importCredentials.stepUpHint")}</p>}
					{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
					<Button type="submit" disabled={!canIssue}>{issuing ? t("importCredentials.issuing") : t("importCredentials.issue")}</Button>
				</form>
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
			/>
		</div>
	);
}
