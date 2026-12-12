/** What the sign-in page needs to know about OIDC (built on the server, `oidcLoginOptions`). */
export type SsoLoginOptions = {
	/** `OIDC_BUTTON_LABEL`, or null for the translated default. */
	label: string | null;
	/** `OIDC_DISABLE_PASSWORD_LOGIN`: show only the SSO button, plus a discreet administrator link. */
	passwordDisabled: boolean;
};

export type SsoHandoverResponse = {
	ok?: boolean;
	token?: string;
	redirect?: string;
	mfaRequired?: boolean;
	challengeToken?: string;
	methods?: string[];
	stepUpToken?: string;
	/** Fork (rc2 L3): the first binding of this account waits for its password (`/api/auth/oidc/link`). */
	linkRequired?: boolean;
	linkToken?: string;
	email?: string;
	error?: string;
	code?: string;
};

export type OidcStepUpAvailability = {
	available: boolean;
	codeRequired?: boolean;
	label?: string | null;
};
