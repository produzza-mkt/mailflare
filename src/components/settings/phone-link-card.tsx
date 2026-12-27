"use client";

import { useState } from "react";
import QRCode from "qrcode";
import { Smartphone } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button } from "@/components/ui/button";
import { confirmDestructive } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createPhoneLink, endOtherSessions } from "./phone-link-utils";
import { useSecurityStatus } from "./security-status-store";
import { StepUpDialog } from "./step-up-dialog";

/** Settings > Devices: a QR code that signs this person in on a phone, plus the way out when a phone is lost. */
export function PhoneLinkCard() {
	const { t } = useLanguage();
	const { status } = useSecurityStatus();
	const [confirming, setConfirming] = useState(false);
	const [qr, setQr] = useState<string | null>(null);
	const [message, setMessage] = useState<string | null>(null);

	// The link signs in without a password: it is drawn here and never stored or sent anywhere.
	async function authorized(stepUpToken: string) {
		const url = await createPhoneLink(stepUpToken);
		setQr(await QRCode.toDataURL(url, { margin: 1, width: 240, errorCorrectionLevel: "M" }));
	}

	async function signOutOthers() {
		if (!await confirmDestructive(t("phoneLink.endOthersConfirm"))) return;
		await endOtherSessions().then(() => setMessage(t("phoneLink.endOthersDone")), () => setMessage(t("phoneLink.failed")));
	}

	return (
		<section className="space-y-3 border-b border-line-subtle pb-6">
			<h2 className="text-base font-medium">{t("phoneLink.title")}</h2>
			<p className="text-sm text-fg-muted">{t("phoneLink.description")}</p>
			<div className="flex flex-wrap gap-2">
				<Button onClick={() => { setMessage(null); setConfirming(true); }}><Smartphone className="h-4 w-4" />{t("phoneLink.show")}</Button>
				<Button variant="outline" onClick={() => void signOutOthers()}>{t("phoneLink.endOthers")}</Button>
			</div>
			{message && <p role="status" className="text-sm text-fg-muted">{message}</p>}
			<StepUpDialog
				open={confirming}
				hasPassword={status?.passwordSet ?? false}
				hasPasskey={(status?.passkeys.length ?? 0) > 0}
				requireSecondFactor={status?.requireSecondFactor ?? false}
				totpEnabled={status?.totpEnabled ?? false}
				action="phone_link.create"
				onOpenChange={setConfirming}
				onAuthorized={authorized}
			/>
			<Dialog open={!!qr} onOpenChange={(open) => { if (!open) setQr(null); }}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{t("phoneLink.title")}</DialogTitle>
						<DialogDescription>{t("phoneLink.scan")}</DialogDescription>
					</DialogHeader>
					{qr && <img src={qr} alt={t("phoneLink.scan")} width={240} height={240} className="mx-auto rounded-lg bg-white" />}
				</DialogContent>
			</Dialog>
		</section>
	);
}
