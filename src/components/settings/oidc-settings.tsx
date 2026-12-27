"use client";

import { useEffect, useRef, useState } from "react";
import toast from "react-hot-toast";
import { Trash2 } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button } from "@/design-system";
import { readOidcReason, type OidcReason } from "@/lib/auth/oidc/reasons";
import { authErrorText } from "@/lib/auth/error-messages";
import { ClientRequestError } from "@/lib/http/client-error";
import { startOidcLink, unlinkOidc } from "./oidc-settings-utils";
import { refreshSecurityStatus, useSecurityStatus } from "./security-status-store";
import { StepUpDialog } from "./step-up-dialog";

/** Link or unlink the single sign-on identity. Renders nothing while sign-on is off. */
export function OidcSettings() {
	const { t } = useLanguage();
	const { status } = useSecurityStatus();
	const [pending, setPending] = useState<"link" | "unlink" | null>(null);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	// Why the last link attempt failed, read from the address; the text needs the provider name, which may load later.
	const [failure, setFailure] = useState<OidcReason | "unknown" | null>(null);
	const readRef = useRef(false);
	const oidc = status?.oidc ?? null;

	// The link callback returns here with ?oidc=linked or ?oidc=error; read it once and drop it.
	useEffect(() => {
		if (readRef.current) return;
		const params = new URLSearchParams(window.location.search);
		const outcome = params.get("oidc");
		if (outcome !== "linked" && outcome !== "error") return;
		readRef.current = true;
		const reason = readOidcReason(params.get("reason"));
		params.delete("oidc");
		params.delete("reason");
		const query = params.toString();
		window.history.replaceState(null, "", window.location.pathname + (query ? `?${query}` : "") + window.location.hash);
		if (outcome === "linked") {
			void refreshSecurityStatus(true);
			setPending(null);
			setMessage("linked");
		} else {
			setFailure(reason ?? "unknown");
		}
		// Runs once per page load; `readRef` is the guard.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	// Link and unlink results are a toast; the text needs the provider name, which may load after the address is read.
	useEffect(() => {
		if (!message || !oidc) return;
		toast.success(t(message === "linked" ? "oidc.linkedNotice" : "oidc.unlinkedNotice", { label: oidc.label }));
		// eslint-disable-next-line react-hooks/set-state-in-effect -- the notice is shown once.
		setMessage(null);
	}, [message, oidc, t]);

	if (!status || !oidc) return null;
	const label = oidc.label;
	// A code without its own text falls back to "Could not unlink {label}.", so every text gets the label.
	const unlinkErrorText = (code: unknown) => authErrorText(code, (key) => t(key, { label }), "oidc.unlinkFailed");
	// Password sign-in off and no passkey: this link is the only way in, and no step-up could be offered.
	const lastMethod = !status.passwordLoginEnabled && status.passkeys.length === 0;

	async function authorized(token: string) {
		setError(null);
		setFailure(null);
		setMessage(null);
		if (pending === "link") {
			try {
				const url = await startOidcLink(token);
				window.location.assign(url);
			} catch (err) {
				setError(authErrorText(err instanceof ClientRequestError ? err.code : undefined, t, "authError.oidcFailed"));
				setPending(null);
			}
			return;
		}
		try {
			await unlinkOidc(token);
			await refreshSecurityStatus(true);
			setMessage("unlinked");
		} catch (err) {
			setError(unlinkErrorText(err instanceof ClientRequestError ? err.code : undefined));
		}
		setPending(null);
	}

	const linkedAt = oidc.linked && oidc.linkedAt ? new Date(oidc.linkedAt).toLocaleDateString() : null;
	return (
		<div id="oidc" className="scroll-mt-6 space-y-4">
			<div className="flex items-center justify-between gap-4">
				<div className="min-w-0 flex-1">
					<h3 className="text-sm font-semibold text-fg">{t("oidc.settingsTitle", { label })}</h3>
					<p className="mt-1 text-sm text-fg-muted">
						{linkedAt ? t("oidc.linkedSince", { date: linkedAt }) : t("oidc.settingsDescription", { label })}
					</p>
				</div>
				{oidc.linked ? (
					<Button
						type="button"
						variant="destructive"
						className="shrink-0"
						onClick={() => {
							if (lastMethod) {
								setMessage(null);
								setError(unlinkErrorText("last_method"));
							} else setPending("unlink");
						}}
					>
						<Trash2 className="h-4 w-4" />
						{t("oidc.unlink")}
					</Button>
				) : (
					<Button type="button" className="shrink-0" onClick={() => setPending("link")}>{t("oidc.link", { label })}</Button>
				)}
			</div>
			{(error || failure) && (
				<Alert tone="danger" role="alert">
					{error ?? (failure && failure !== "unknown" ? t(`oidc.reason.${failure}`, { label }) : t("authError.oidcFailed"))}
				</Alert>
			)}
			<StepUpDialog
				open={!!pending}
				hasPassword={status.passwordSet}
				hasPasskey={status.passkeys.length > 0}
				requireSecondFactor={status.requireSecondFactor}
				totpEnabled={status.totpEnabled}
				action={pending === "unlink" ? "oidc.unlink" : "oidc.link"}
				title={t(pending === "unlink" ? "oidc.unlinkStepUpTitle" : "oidc.linkStepUpTitle", { label })}
				description={t(pending === "unlink" ? "oidc.unlinkStepUpDescription" : "oidc.linkStepUpDescription", { label })}
				onOpenChange={(open) => !open && setPending(null)}
				onAuthorized={authorized}
			/>
		</div>
	);
}
