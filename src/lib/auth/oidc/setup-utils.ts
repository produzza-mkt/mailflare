import { escapeHtml } from "@/lib/auth/password-reset-utils";
import type { Translator } from "@/lib/i18n/utils";

export const SETUP_LINK_DAYS = 7;

/** The setup page address. The token sits in the fragment, so no server, log or Referer sees it. */
export function setupLinkUrl(origin: string, token: string): string {
	return `${origin}/sso-setup#${token}`;
}

export function buildSsoSetupEmail(
	t: Translator,
	{ email, appName, label, link, days }: { email: string; appName: string; label: string; link: string; days: number },
): { subject: string; text: string; html: string } {
	const intro = t("oidc.setupMail.intro", { email, appName, label });
	const instructions = t("oidc.setupMail.instructions", { days, label });
	const ignore = t("oidc.setupMail.ignore");
	return {
		subject: t("oidc.setupMail.subject", { appName, label }),
		text: [intro, "", instructions, link, "", ignore].join("\n"),
		html: `<p>${escapeHtml(intro)}</p><p>${escapeHtml(instructions)}</p><p><a href="${escapeHtml(link)}">${escapeHtml(link)}</a></p><p>${escapeHtml(ignore)}</p>`,
	};
}
