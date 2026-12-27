"use client";

import { useEffect, useState } from "react";
import { Cloud } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { Alert, Button } from "@/design-system";
import { startSsoSetup, SETUP_TOKEN_PATTERN } from "./utils";

export function SsoSetupClient({ label }: { label: string }) {
	const { t } = useLanguage();
	const [token, setToken] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);

	// The token travels in the fragment; it leaves the address bar before anything else happens.
	useEffect(() => {
		const value = window.location.hash.replace(/^#/, "");
		if (value) window.history.replaceState(null, "", window.location.pathname + window.location.search);
		// eslint-disable-next-line react-hooks/set-state-in-effect -- reads the fragment once on the client.
		setToken(SETUP_TOKEN_PATTERN.test(value) ? value : "");
	}, []);

	async function onContinue() {
		if (!token || loading) return;
		setLoading(true);
		setError(null);
		const result = await startSsoSetup(token);
		if (result.ok) {
			window.location.assign(result.url);
			return;
		}
		setError(result.invalid ? t("oidc.setup.invalid") : t("oidc.setup.failed", { label }));
		setLoading(false);
	}

	const invalid = token === "";
	return (
		<AuthShell icon={Cloud} title={t("oidc.setup.title", { label })} description={t("oidc.setup.description", { label })}>
			<div className="space-y-5">
				{(error || invalid) && <Alert tone="danger" role="alert">{error ?? t("oidc.setup.invalid")}</Alert>}
				<Button type="button" className="h-11 w-full rounded-full" disabled={loading || !token} onClick={() => void onContinue()}>
					<Cloud className="h-4 w-4" />
					{t("auth.continueWith", { label })}
				</Button>
			</div>
		</AuthShell>
	);
}
