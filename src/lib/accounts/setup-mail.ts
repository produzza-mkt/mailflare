import { getOidcConfig } from "@/lib/auth/oidc/config";
import { sendSetupEmails } from "@/lib/auth/oidc/setup";
import { requestPasswordReset } from "@/lib/auth/password-reset";
import { trustedResetOrigin } from "@/lib/auth/password-reset-utils";
import { getServerTranslator } from "@/lib/i18n/server";

/**
 * Mails a new account the link to set itself up, at its personal address: single sign-on setup when that is
 * configured, else a password reset. False when nothing was sent (no trusted address, no sender, no personal email).
 */
export async function sendAccountSetupMail(env: CloudflareEnv, input: { userId: string; email: string; requestUrl: string }): Promise<boolean> {
	const origin = trustedResetOrigin(env, input.requestUrl);
	if (!origin) return false;
	try {
		const oidc = getOidcConfig(env);
		const t = await getServerTranslator();
		if (oidc) {
			const [sent] = await sendSetupEmails(env, { userIds: [input.userId], origin, label: oidc.label, t });
			return sent?.status === "sent";
		}
		return await requestPasswordReset(env, input.email, origin, t);
	} catch (error) {
		console.error("Account setup email failed", error);
		return false;
	}
}
