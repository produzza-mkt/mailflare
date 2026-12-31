"use client";

import { useEffect, useRef, useState } from "react";
import { AuthShell } from "@/components/auth/auth-shell";
import { Smartphone } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { authErrorText } from "@/lib/auth/error-messages";
import { ClientRequestError } from "@/lib/http/client-error";
import { enablePushNotifications, getPushState } from "@/lib/push/client";
import { isAppleMobile, isInstalled, redeemPhoneLink, type InstallPromptEvent } from "./utils";

type Step = "loading" | "confirm" | "ready" | "failed";

export function PhoneClient() {
	const { t } = useLanguage();
	const token = useRef<string | null>(null);
	const [step, setStep] = useState<Step>("loading");
	const [email, setEmail] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [install, setInstall] = useState<InstallPromptEvent | null>(null);
	const [installed, setInstalled] = useState(false);
	const [push, setPush] = useState<"hidden" | "off" | "on">("hidden");

	// The browser may offer the install before the person has signed in, so the offer is kept for later.
	useEffect(() => {
		const keep = (event: Event) => { event.preventDefault(); setInstall(event as InstallPromptEvent); };
		const done = () => setInstalled(true);
		window.addEventListener("beforeinstallprompt", keep);
		window.addEventListener("appinstalled", done);
		return () => { window.removeEventListener("beforeinstallprompt", keep); window.removeEventListener("appinstalled", done); };
	}, []);

	// The code leaves the address bar (and the history) before anything else happens.
	useEffect(() => {
		if (window.location.hash.length > 1) {
			token.current = window.location.hash.slice(1);
			window.history.replaceState(null, "", window.location.pathname);
		}
		const code = token.current;
		(code ? redeemPhoneLink(code, false) : Promise.reject(new Error("no code")))
			.then((data) => { setEmail(data.email ?? ""); setStep("confirm"); })
			.catch(() => setStep("failed"));
	}, []);

	async function signIn() {
		if (!token.current) return;
		setBusy(true);
		setError(null);
		try {
			await redeemPhoneLink(token.current, true);
			token.current = null;
			setInstalled(isInstalled());
			setStep("ready");
			const state = await getPushState().catch(() => null);
			if (state?.supported && state.configured && state.permission !== "denied") setPush(state.subscribed ? "on" : "off");
		} catch (err) {
			setError(authErrorText(err instanceof ClientRequestError ? err.code : undefined, t, "phoneLink.expired"));
		} finally {
			setBusy(false);
		}
	}

	async function installApp() {
		if (!install) return;
		await install.prompt();
		const { outcome } = await install.userChoice;
		// A prompt can be shown only once.
		setInstall(null);
		if (outcome === "accepted") setInstalled(true);
	}

	async function turnOnNotifications() {
		setBusy(true);
		setError(null);
		try {
			await enablePushNotifications();
			setPush("on");
		} catch {
			setError(t("settings.push.updateFailed"));
		} finally {
			setBusy(false);
		}
	}

	const apple = step === "ready" && isAppleMobile();
	const description = step === "confirm" ? t("phoneLink.confirm", { email }) : step === "failed" ? t("phoneLink.expired") : step === "ready" ? t("phoneLink.ready") : undefined;
	return (
		<AuthShell icon={Smartphone} title={t("phoneLink.title")} description={description}>
			<div className="flex flex-col gap-4">
				{error && <p role="alert" className="text-sm text-red-600">{error}</p>}
				{step === "confirm" && <Button size="lg" disabled={busy} onClick={() => void signIn()}>{t("phoneLink.signIn")}</Button>}
				{step === "ready" && (
					<>
						{installed ? <p className="text-sm text-neutral-600">{t("phoneLink.installed")}</p>
							: install ? <Button size="lg" onClick={() => void installApp()}>{t("phoneLink.install")}</Button>
							: <p className="text-sm leading-6 text-neutral-600">{apple ? t("phoneLink.installApple") : t("phoneLink.installMenu")}</p>}
						{push === "off" && <Button size="lg" variant="outline" disabled={busy} onClick={() => void turnOnNotifications()}>{t("phoneLink.notify")}</Button>}
						{push === "on" && <p className="text-sm text-neutral-600">{t("phoneLink.notifyOn")}</p>}
						<Button size="lg" variant="outline" onClick={() => window.location.assign("/")}>{t("phoneLink.open")}</Button>
					</>
				)}
			</div>
		</AuthShell>
	);
}
