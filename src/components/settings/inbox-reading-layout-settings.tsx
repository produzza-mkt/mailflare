"use client";

import { SettingRow } from "@/design-system";
import { useLanguage } from "@/components/language-provider";
import { Switch } from "@/components/ui/switch";
import { useAutoAdvanceEnabled } from "@/components/messages/use-auto-advance";

export function InboxReadingLayoutSettings() {
	const { t } = useLanguage();
	const [autoAdvance, setAutoAdvance] = useAutoAdvanceEnabled();

	return (
		<div>
			<SettingRow label={t("settings.reading.autoAdvanceTitle")} description={t("settings.reading.autoAdvanceDescription")}>
				<Switch checked={autoAdvance} onCheckedChange={setAutoAdvance} aria-label={t("settings.reading.autoAdvanceTitle")} />
			</SettingRow>
		</div>
	);
}
