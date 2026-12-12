"use client";

import { useEffect, useRef } from "react";
import { Button } from "@/design-system";
import { LogIn } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { claimSsoLogin, ssoErrorKey, ssoStartUrl, stripSearchParams } from "@/lib/auth/oidc/client";
import type { SsoLoginOptions } from "@/lib/auth/oidc/client-types";

/** "Sign in with <provider>": a link to the OIDC start route, so the browser goes to the provider. */
export function SsoSignIn({ options, adding = false, disabled = false, showSeparator = true }: { options: SsoLoginOptions; adding?: boolean; disabled?: boolean; showSeparator?: boolean }) {
	const { t } = useLanguage();
	const label = options.label ? t("sso.signInWith", { provider: options.label }) : t("sso.signIn");
	const href = ssoStartUrl({ adding });
	// Carry the `next` the sign-in page was opened with, if any; the server keeps only same-origin paths.
	function withNext(event: React.MouseEvent<HTMLAnchorElement>) {
		const next = new URLSearchParams(window.location.search).get("next");
		if (!next) return;
		event.preventDefault();
		window.location.assign(ssoStartUrl({ next, adding }));
	}
	return (
		<div className="mb-5 space-y-5">
			<Button asChild className="h-11 w-full rounded-full" aria-disabled={disabled || undefined}>
				<a href={href} onClick={withNext}>
					<LogIn className="h-4 w-4" aria-hidden="true" />
					{label}
				</a>
			</Button>
			{showSeparator && <p className="text-center text-xs uppercase tracking-wide text-fg-muted">{t("passkey.or")}</p>}
		</div>
	);
}

/**
 * On the sign-in page after the provider sent the browser back: shows the callback's error code
 * (`?sso_error=`), or claims the pending second step (`?sso=mfa`) so the usual code or passkey screen
 * can finish the sign-in, or (fork, rc2 L3) the password confirmation of a first binding (`?sso=link`). The challenge
 * and the link token come from the handover endpoint, never from the URL.
 */
export function useSsoReturn({ onError, onSecondStep, onLinkRequired }: {
	onError: (message: string) => void;
	onSecondStep: (pending: { challengeToken: string; methods: string[]; redirect?: string }) => void;
	onLinkRequired: (pending: { linkToken: string; email: string; redirect?: string }) => void;
}) {
	const { t } = useLanguage();
	const handled = useRef(false);
	const callbacks = useRef({ onError, onSecondStep, onLinkRequired, t });
	useEffect(() => {
		callbacks.current = { onError, onSecondStep, onLinkRequired, t };
	});

	useEffect(() => {
		if (handled.current) return;
		handled.current = true;
		const params = new URLSearchParams(window.location.search);
		const errorCode = params.get("sso_error");
		const pending = params.get("sso") === "mfa" || params.get("sso") === "link";
		stripSearchParams(["sso_error", "sso"]);
		const { onError: showError, onSecondStep: continueWith, onLinkRequired: confirmWith, t: translate } = callbacks.current;
		if (errorCode) {
			showError(translate(ssoErrorKey(errorCode)));
			return;
		}
		if (!pending) return;
		void claimSsoLogin()
			.then(({ ok, data }) => {
				if (ok && data.mfaRequired && data.challengeToken) continueWith({ challengeToken: data.challengeToken, methods: data.methods ?? [], redirect: data.redirect });
				else if (ok && data.linkRequired && data.linkToken) confirmWith({ linkToken: data.linkToken, email: data.email ?? "", redirect: data.redirect });
				else showError(translate(ssoErrorKey(data.code)));
			})
			.catch(() => showError(translate("auth.loginUnreachable")));
	}, []);
}
