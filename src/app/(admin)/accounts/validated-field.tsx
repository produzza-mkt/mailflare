"use client";

import type { ReactNode } from "react";
import type { TranslationKey } from "@/lib/i18n/types";
import { useLanguage } from "@/components/language-provider";
import { Tooltip } from "@/design-system";

/** Shows what is wrong with a field when the pointer or focus is on it. The wrapper stays put so typing is never interrupted. */
export function ValidatedField({ error, children }: { error: TranslationKey | null; children: ReactNode }) {
	const { t } = useLanguage();
	return <Tooltip label={error ? t(error) : null} keepWrapper className="w-full">{children}</Tooltip>;
}
