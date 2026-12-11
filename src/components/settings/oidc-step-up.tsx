"use client";

import { useEffect, useRef, useState } from "react";
import { Button, Input, Label } from "@/design-system";
import { LogIn } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { authErrorText } from "@/lib/auth/error-messages";
import { loadOidcStepUp, ssoErrorKey, startOidcStepUp } from "@/lib/auth/oidc/client";
import type { OidcStepUpAvailability } from "@/lib/auth/oidc/client-types";
import { ClientRequestError } from "@/lib/http/client-error";

/**
 * "Confirm with <provider>" inside the step-up dialog: re-authenticates at the OIDC provider (a fresh
 * sign-in is forced there) and comes back to this page, whose owner claims the grant with
 * `readOidcStepUpReturn`.
 * When the account's rules also call for an authenticator code, it is asked for here, before leaving.
 */
export function OidcStepUpOption({ action, targetUserId, busy, primary, onAvailable, onBeforeRedirect, onError }: {
	action: string;
	targetUserId?: string;
	busy: boolean;
	/** The only way to confirm on this account: shown as the main button. */
	primary: boolean;
	onAvailable: (available: boolean) => void;
	onBeforeRedirect?: () => void;
	onError: (message: string | null) => void;
}) {
	const { t } = useLanguage();
	const [availability, setAvailability] = useState<OidcStepUpAvailability | null>(null);
	const [code, setCode] = useState("");
	const [leaving, setLeaving] = useState(false);
	const report = useRef(onAvailable);
	useEffect(() => {
		report.current = onAvailable;
	});

	useEffect(() => {
		let cancelled = false;
		void loadOidcStepUp(action).then((next) => {
			if (cancelled) return;
			setAvailability(next);
			report.current(next.available);
		}).catch(() => report.current(false));
		return () => { cancelled = true; };
	}, [action]);

	if (!availability?.available) return null;
	const label = availability.label ? t("sso.confirmWith", { provider: availability.label }) : t("sso.confirm");

	async function go() {
		setLeaving(true);
		onError(null);
		try {
			onBeforeRedirect?.();
			const url = await startOidcStepUp({
				action,
				targetUserId,
				code: availability?.codeRequired ? code.trim() : undefined,
				returnTo: `${window.location.pathname}${window.location.search}`,
			});
			window.location.assign(url);
		} catch (error) {
			setLeaving(false);
			const code = error instanceof ClientRequestError ? error.code : undefined;
			onError(code === "sso_unavailable" ? t(ssoErrorKey(code)) : authErrorText(code, t, "passkey.verifyFailed"));
		}
	}

	return (
		<form
			className="space-y-3"
			onSubmit={(event) => {
				event.preventDefault();
				void go();
			}}
		>
			{!primary && <p className="text-center text-xs uppercase tracking-wide text-fg-muted">{t("passkey.or")}</p>}
			{availability.codeRequired && (
				<div className="space-y-2">
					<Label htmlFor="oidc-step-up-code">{t("mfa.code")}</Label>
					<Input
						id="oidc-step-up-code"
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
			<Button type="submit" className="w-full" variant={primary ? "default" : "outline"} disabled={busy || leaving}>
				<LogIn className="h-4 w-4" aria-hidden="true" />
				{leaving ? t("common.pleaseWait") : label}
			</Button>
			<p className="text-xs leading-5 text-fg-muted">{t("sso.confirmHint")}</p>
		</form>
	);
}
