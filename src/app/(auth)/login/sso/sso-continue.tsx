"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Alert, Button, Spinner } from "@/design-system";
import { Mail } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { setClientSessionToken } from "@/lib/auth/client";
import { claimSsoLogin, ssoErrorKey } from "@/lib/auth/oidc/client";

/**
 * The callback already set the session cookie. The web client also keeps the session token as its
 * Bearer header (live updates, account-scoped caches and polling key on it), so this page claims the
 * token once from the same-origin handover endpoint, the way `/api/auth/switch` hands it over, and
 * continues to the page the sign-in started from. The token never appears in a URL.
 */
export function SsoContinue() {
	const { t } = useLanguage();
	const router = useRouter();
	const [error, setError] = useState<string | null>(null);
	const started = useRef(false);

	useEffect(() => {
		if (started.current) return;
		started.current = true;
		void claimSsoLogin()
			.then(({ ok, data }) => {
				if (ok && data.token) {
					setClientSessionToken(data.token);
					router.replace(data.redirect ?? "/inbox");
					router.refresh();
					return;
				}
				setError(t(ssoErrorKey(data.code)));
			})
			.catch(() => setError(t("auth.loginUnreachable")));
	}, [router, t]);

	return (
		<AuthShell icon={Mail} title={t("auth.signIn")} description={error ? t("sso.continueFailed") : t("sso.continuing")}>
			{error ? (
				<div className="space-y-5">
					<Alert tone="danger" role="alert">{error}</Alert>
					<Button asChild variant="outline" className="h-11 w-full rounded-full">
						<Link href="/login">{t("auth.backToSignIn")}</Link>
					</Button>
				</div>
			) : (
				<div className="flex justify-center py-6" aria-live="polite"><Spinner /></div>
			)}
		</AuthShell>
	);
}
