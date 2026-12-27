import { ssoVar, type SsoEnv } from "./sso-env";

/** Password sign-in stays on unless COWORKINC_PASSWORD_LOGIN (or PASSWORD_LOGIN) is exactly "off" (case and surrounding space ignored). */
export function isPasswordLoginEnabled(env: SsoEnv): boolean {
	return ssoVar(env, "PASSWORD_LOGIN")?.toLowerCase() !== "off";
}
