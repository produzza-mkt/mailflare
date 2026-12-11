"use client";

import { useEffect, useState } from "react";
import { authFetch } from "@/lib/auth/client";
import { useLanguage } from "@/components/language-provider";

type Alert = { id: string; provider: string; scope: string; threshold: number; detail: { reason?: string | null } | null };

/**
 * Fork (docs/outbound-delivery.md): open sending-quota alerts, for admins, on every admin page. The request answers
 * 403 to everyone else, and the banner then stays empty.
 */
export function OutboundAlertsBanner() {
	const { t } = useLanguage();
	const [alerts, setAlerts] = useState<Alert[]>([]);

	useEffect(() => {
		let cancelled = false;
		authFetch("/api/admin/outbound")
			.then(async (response) => (response.ok ? ((await response.json()) as { alerts?: Alert[] }) : null))
			.then((data) => { if (!cancelled && data?.alerts) setAlerts(data.alerts); })
			.catch(() => {});
		return () => { cancelled = true; };
	}, []);

	if (!alerts.length) return null;
	const dismiss = (id: string) => {
		setAlerts((list) => list.filter((alert) => alert.id !== id));
		void authFetch("/api/admin/outbound", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ acknowledge: id }) }).catch(() => {});
	};
	return (
		<div role="status" className="mb-4 space-y-2">
			{alerts.map((alert) => (
				<div key={alert.id} className="flex items-start justify-between gap-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
					<p>{alert.provider === "ceiling"
						? t(alert.scope === "tenant" ? "outbound.alert.ceilingTenant" : "outbound.alert.ceilingAccount", { account: alert.detail?.reason ?? "" })
						: alert.detail?.reason
						? t("outbound.alert.exhausted", { provider: alert.provider, scope: alert.scope })
						: t("outbound.alert.threshold", { provider: alert.provider, scope: alert.scope, threshold: alert.threshold })}</p>
					<button type="button" className="shrink-0 underline" onClick={() => dismiss(alert.id)}>{t("outbound.alert.dismiss")}</button>
				</div>
			))}
		</div>
	);
}
