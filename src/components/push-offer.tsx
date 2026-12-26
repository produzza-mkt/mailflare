"use client";

import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";
import { Bell, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button, IconButton, zLayer } from "@/design-system";
import { AUTH_SESSION_CHANGED_EVENT } from "@/lib/auth/client";
import { enablePushNotifications, getPushState, isPushOfferDismissed, setPushOfferDismissed } from "@/lib/push/client";

/**
 * Asks once, inside the installed app, to turn on new-mail alerts. A browser only grants the permission from a tap,
 * so installing the app is not enough. Reading the state also saves an existing subscription again, which ties it to
 * the current session after a new sign-in.
 */
export function PushOffer() {
	const { t } = useLanguage();
	const pathname = usePathname();
	const [offered, setOffered] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);

	useEffect(() => {
		if (!window.matchMedia("(display-mode: standalone)").matches) return;
		let cancelled = false;
		const check = () => {
			// Signed out, the server refuses and there is nothing to offer.
			void getPushState().catch(() => null).then((state) => {
				if (cancelled) return;
				setOffered(!!state?.supported && state.configured && !state.subscribed && state.permission !== "denied" && !isPushOfferDismissed());
			});
		};
		check();
		window.addEventListener(AUTH_SESSION_CHANGED_EVENT, check);
		return () => { cancelled = true; window.removeEventListener(AUTH_SESSION_CHANGED_EVENT, check); };
	}, []);

	async function turnOn() {
		setBusy(true);
		setError(false);
		try {
			await enablePushNotifications();
			setOffered(false);
		} catch {
			if (Notification.permission === "denied") setOffered(false);
			else setError(true);
		} finally {
			setBusy(false);
		}
	}

	// These two pages have the same switch.
	if (!offered || pathname === "/phone" || pathname === "/settings/notifications") return null;
	return (
		<div className={`fixed inset-x-4 top-4 ${zLayer.menu} mx-auto max-w-sm rounded-xl border border-line bg-surface p-4 shadow-xl`}>
			<div className="flex items-start gap-3">
				<Bell className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
				<div className="flex min-w-0 flex-1 flex-col items-start gap-3">
					<p className="text-sm text-fg-body">{t("settings.push.description")}</p>
					{error && <p role="alert" className="text-sm text-danger">{t("settings.push.updateFailed")}</p>}
					<Button disabled={busy} onClick={() => void turnOn()}>{t("phoneLink.notify")}</Button>
				</div>
				<IconButton aria-label={t("notification.dismiss")} onClick={() => { setPushOfferDismissed(true); setOffered(false); }}>
					<X className="h-4 w-4" />
				</IconButton>
			</div>
		</div>
	);
}
