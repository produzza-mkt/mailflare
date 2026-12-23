"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "@/components/icons";
import { AuthShell } from "@/components/auth/auth-shell";
import { useLanguage } from "@/components/language-provider";
import { publishStepUpAnswer } from "@/components/settings/step-up-sso";
import { readOidcReason, type OidcReason } from "@/lib/auth/oidc/reasons";

export function SsoConfirmedClient({ label }: { label: string }) {
	const { t } = useLanguage();
	const [state, setState] = useState<{ ok: boolean; reason: OidcReason | null } | null>(null);

	// The ticket travels in the fragment; it leaves the address bar before anything else happens.
	useEffect(() => {
		const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
		if (window.location.hash) window.history.replaceState(null, "", window.location.pathname);
		const flow = params.get("flow");
		// Effects run twice in development: the second pass finds no fragment and keeps the first answer.
		if (!flow) return;
		const ticket = params.get("ticket");
		const reason = readOidcReason(params.get("error"));
		publishStepUpAnswer(ticket ? { flow, ticket } : { flow, reason: reason ?? "internal" });
		// eslint-disable-next-line react-hooks/set-state-in-effect -- reads the fragment once on the client.
		setState({ ok: !!ticket, reason });
		if (ticket) window.close();
	}, []);

	if (!state) return <AuthShell icon={ShieldCheck} title={t("oidc.stepUp.confirm", { label })}>{null}</AuthShell>;
	const failed = !state.ok;
	return (
		<AuthShell
			icon={ShieldCheck}
			title={failed ? t("oidc.stepUp.pageFailedTitle") : t("oidc.stepUp.pageTitle")}
			description={failed ? `${state.reason ? `${t(`oidc.reason.${state.reason}`, { label })} ` : ""}${t("oidc.stepUp.pageFailed")}` : t("oidc.stepUp.pageDone")}
		>
			{null}
		</AuthShell>
	);
}
