"use client";

import { useEffect, useRef, useState } from "react";
import { Cloud, KeyRound, ShieldCheck } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { authErrorText } from "@/lib/auth/error-messages";
import { isPasskeyCancellation } from "@/lib/auth/webauthn/browser-errors";
import { ClientRequestError } from "@/lib/http/client-error";
import { loadSecurityStatus, stepUpWithPasskey, stepUpWithPassword } from "./passkey-settings-utils";
import type { SecurityStatus } from "./passkey-settings-types";
import { askProvider, SsoStepUpError, stepUpWithTicket } from "./step-up-sso";

/**
 * One reusable "prove it is still you" dialog. Passkeys are the primary
 * choice when available; the password path and a new single sign-on (when the
 * account is linked) remain available where the account policy allows them.
 */
export function StepUpDialog({
	open,
	hasPassword,
	hasPasskey = false,
	requireSecondFactor = false,
	totpEnabled = false,
	action,
	title,
	description,
	step,
	targetUserId,
	onOpenChange,
	onAuthorized,
}: {
	open: boolean;
	hasPassword: boolean;
	hasPasskey?: boolean;
	requireSecondFactor?: boolean;
	totpEnabled?: boolean;
	action: string;
	title?: string;
	description?: string;
	/** Position in a multi-step flow, so each confirmation says where it is. */
	step?: { current: number; total: number };
	targetUserId?: string;
	onOpenChange: (open: boolean) => void;
	/** Return true to keep the dialog open for the next step of the same flow. */
	onAuthorized: (stepUpToken: string) => void | boolean | Promise<void | boolean>;
}) {
	const { t } = useLanguage();
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	// undefined while loading, null when it could not be read: the pages know nothing about single sign-on.
	const [status, setStatus] = useState<SecurityStatus | null | undefined>(undefined);
	const [ssoCode, setSsoCode] = useState("");
	const [ssoWaiting, setSsoWaiting] = useState(false);
	const ssoAttempt = useRef<AbortController | null>(null);

	useEffect(() => {
		if (!open) return;
		let current = true;
		loadSecurityStatus().then(
			(next) => current && setStatus(next),
			() => current && setStatus(null),
		);
		return () => {
			current = false;
			ssoAttempt.current?.abort();
		};
	}, [open]);

	const ssoLabel = status?.oidc?.linked && (!status.requireSecondFactor || status.totpEnabled) ? status.oidc.label : null;
	const ssoNeedsCode = !!status && (status.requireSecondFactor || (action === "mfa.disable" && status.totpEnabled));
	const passwordPathAllowed = hasPassword && (!requireSecondFactor || totpEnabled);
	const needsCode = hasPassword && totpEnabled && (requireSecondFactor || action === "mfa.disable");
	const showPasswordForm = !hasPasskey || showPassword || !passwordPathAllowed;
	const canUsePasskey = hasPasskey;

	function close(next: boolean) {
		onOpenChange(next);
		if (!next) {
			ssoAttempt.current?.abort();
			setSsoWaiting(false);
			setSsoCode("");
			setPassword("");
			setCode("");
			setShowPassword(false);
			setError(null);
		}
	}

	/** A second click starts over: the page cannot tell that the provider's window was closed. */
	async function confirmWithSso(label: string) {
		ssoAttempt.current?.abort();
		const attempt = new AbortController();
		ssoAttempt.current = attempt;
		setSsoWaiting(true);
		setError(null);
		try {
			const ticket = await askProvider(attempt.signal);
			setSsoWaiting(false);
			await authorize(() => stepUpWithTicket(ticket, ssoNeedsCode ? ssoCode : undefined, action, targetUserId));
		} catch (err) {
			if (attempt.signal.aborted) return;
			setSsoWaiting(false);
			if (err instanceof SsoStepUpError) {
				setError(err.reason === "popup_blocked" ? t("oidc.stepUp.popupBlocked", { label }) : t(`oidc.reason.${err.reason}`, { label }));
				return;
			}
			setError(authErrorText(err instanceof ClientRequestError ? err.code : undefined, t, "passkey.verifyFailed"));
		}
	}

	async function authorize(getToken: () => Promise<string>) {
		setBusy(true);
		setError(null);
		try {
			const token = await getToken();
			const keepOpen = await onAuthorized(token);
			if (keepOpen === true) {
				// The next step of the same flow asks for its own proof.
				setPassword("");
				setCode("");
				setSsoCode("");
				setShowPassword(false);
				return;
			}
			close(false);
		} catch (err) {
			setError(
				isPasskeyCancellation(err)
					? t("authError.passkeyCancelled")
					: authErrorText(err instanceof ClientRequestError ? err.code : undefined, t, "passkey.verifyFailed"),
			);
		} finally {
			setBusy(false);
		}
	}

	return (
		<Dialog open={open} onOpenChange={close}>
			<DialogContent className="sm:max-w-[440px]">
				<DialogHeader>
					{step && step.total > 1 && (
						<p aria-live="polite" className="text-xs font-medium uppercase tracking-wide text-neutral-500">
							{t("passkey.stepOf", { current: step.current, total: step.total })}
						</p>
					)}
					<DialogTitle>{title ?? t("passkey.verifyTitle")}</DialogTitle>
					<DialogDescription>{description ?? t("passkey.verifyDescription")}</DialogDescription>
				</DialogHeader>
				{canUsePasskey && (
					<div className="space-y-3">
						<Button type="button" className="w-full" onClick={() => void authorize(() => stepUpWithPasskey(action, targetUserId))} disabled={busy}>
							<KeyRound className="h-4 w-4" />
							{busy ? t("passkey.waiting") : t("passkey.verifyWithPasskey")}
						</Button>
						<p className="flex items-start gap-2 text-xs leading-5 text-neutral-500">
							<ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
							{t("passkey.verifyHint")}
						</p>
						{(passwordPathAllowed || ssoLabel) && (
							<p className="text-center text-xs uppercase tracking-wide text-neutral-500">{t("passkey.or")}</p>
						)}
					</div>
				)}
				{ssoLabel && (
					<form
						onSubmit={(event) => {
							event.preventDefault();
							void confirmWithSso(ssoLabel);
						}}
						className="space-y-3"
					>
						{ssoNeedsCode && (
							<div className="space-y-2">
								<Label htmlFor="step-up-sso-code">{t("mfa.code")}</Label>
								<Input
									id="step-up-sso-code"
									inputMode="text"
									autoComplete="one-time-code"
									autoCapitalize="none"
									autoCorrect="off"
									spellCheck={false}
									value={ssoCode}
									onChange={(event) => setSsoCode(event.target.value)}
									placeholder={t("auth.codePlaceholder")}
									required
								/>
							</div>
						)}
						<Button type="submit" variant={canUsePasskey || passwordPathAllowed ? "outline" : "default"} className="w-full" disabled={busy}>
							<Cloud className="h-4 w-4" />
							{t(ssoWaiting ? "oidc.stepUp.waiting" : "oidc.stepUp.confirm", { label: ssoLabel })}
						</Button>
						{showPasswordForm && passwordPathAllowed && (
							<p className="text-center text-xs uppercase tracking-wide text-neutral-500">{t("passkey.or")}</p>
						)}
					</form>
				)}
				{showPasswordForm && passwordPathAllowed && (
					<form
						onSubmit={(event) => {
							event.preventDefault();
							void authorize(() => stepUpWithPassword(password, needsCode ? code : undefined, action, targetUserId));
						}}
						className="space-y-4"
					>
						<div className="space-y-2">
							<Label htmlFor="step-up-password">{t("common.password")}</Label>
							<Input
								id="step-up-password"
								type="password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								autoFocus={!canUsePasskey}
								required
							/>
						</div>
						{needsCode && (
							<div className="space-y-2">
								<Label htmlFor="step-up-code">{t("mfa.code")}</Label>
								<Input
									id="step-up-code"
									inputMode="text"
									autoComplete="one-time-code"
									autoCapitalize="none"
									autoCorrect="off"
									spellCheck={false}
									value={code}
									onChange={(event) => setCode(event.target.value)}
									placeholder={t("auth.codePlaceholder")}
									required
								/>
							</div>
						)}
						<Button type="submit" variant={canUsePasskey ? "outline" : "default"} disabled={busy}>
							{busy ? t("common.pleaseWait") : t("common.continue")}
						</Button>
					</form>
				)}
				{!canUsePasskey && !passwordPathAllowed && status !== undefined && !ssoLabel && (
					<p role="alert" className="text-sm text-red-600">{t("passkey.verifyUnavailable")}</p>
				)}
				{canUsePasskey && passwordPathAllowed && !showPassword && (
					<button type="button" className="w-full text-center text-sm text-neutral-500 hover:text-neutral-800" onClick={() => setShowPassword(true)}>
						{t("passkey.usePasswordInstead")}
					</button>
				)}
				{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
			</DialogContent>
		</Dialog>
	);
}
