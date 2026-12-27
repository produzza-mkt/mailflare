/** The single sign-on settings, each readable as `COWORKINC_<name>` or, as a fallback, the older `<name>`. */
export type SsoEnv = { [K in SsoVariable as `COWORKINC_${K}` | K]?: string };
export type SsoVariable = "OIDC_ISSUER" | "OIDC_CLIENT_ID" | "OIDC_CLIENT_SECRET" | "OIDC_LABEL" | "OIDC_REQUIRED_CLAIMS" | "PASSWORD_LOGIN";

/** The `COWORKINC_` value when it holds something, else the older name's value. */
export function ssoVar(env: SsoEnv, name: SsoVariable): string | undefined {
	const preferred = env[`COWORKINC_${name}`]?.trim();
	return preferred ? preferred : env[name]?.trim() || undefined;
}
