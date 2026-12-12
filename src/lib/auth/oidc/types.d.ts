import type { StepUpAction } from "@/lib/auth/webauthn/step-up-types";

/** Operator configuration read from the environment (`getOidcConfig`). */
export type OidcConfig = {
	/** `OIDC_ISSUER` exactly as configured (a trailing slash is kept: Authentik's issuers end in one). */
	issuer: string;
	clientId: string;
	clientSecret: string;
	scopes: string;
	/** Text for the sign-in button; null means the translated default. */
	buttonLabel: string | null;
	autoProvision: boolean;
	disablePasswordLogin: boolean;
	/** The provider's sign-in counts as the account's second step (`OIDC_TRUST_MFA`). */
	trustMfa: boolean;
	/** Provider access checks and suspension (docs/sso-oidc.md, "Offboarding"). */
	offboarding: {
		/** `OIDC_OFFBOARDING`: off by default. Adds `offline_access` to the requested scopes. */
		enabled: boolean;
		/** `OIDC_ACCESS_CHECK_MINUTES` (default 15, 5 to 1440): how often each account is checked at the provider. */
		checkIntervalMinutes: number;
		/** `OIDC_REVOCATION_GRACE_MINUTES` (default 15, 0 to 1440): a refusal must persist this long before suspension. */
		graceMinutes: number;
		/** `OIDC_OFFBOARDING_MAX_PER_HOUR` (default 5): more refusals than this at once look like a provider problem, and nobody is suspended. */
		maxPerHour: number;
		/** `OIDC_OFFBOARDING_AUTO_REINSTATE` (default on): a new provider sign-in lifts a suspension this feature made. */
		autoReinstate: boolean;
		/** `OIDC_OFFBOARDING_PRIMARY_ADMIN` (default off): the primary admin is never suspended unless this is on. */
		includePrimaryAdmin: boolean;
	};
	/** `OIDC_BACKCHANNEL_LOGOUT`: accept logout tokens at `/api/auth/oidc/backchannel-logout`. */
	backchannelLogout: boolean;
	/** `<APP_URL>/api/auth/oidc/callback`. */
	redirectUri: string;
	/** Origin of `APP_URL`; every redirect this feature issues is built from it. */
	appOrigin: string;
};

/** The subset of the discovery document this relying party uses. */
export type OidcProviderMetadata = {
	issuer: string;
	authorization_endpoint: string;
	token_endpoint: string;
	jwks_uri: string;
	token_endpoint_auth_methods_supported?: string[];
	code_challenge_methods_supported?: string[];
	id_token_signing_alg_values_supported?: string[];
	/** RFC 9207: the provider says every authorization response carries `iss` (only the boolean `true` counts). */
	authorization_response_iss_parameter_supported?: boolean;
};

export type Jwk = {
	kty?: string;
	kid?: string;
	use?: string;
	alg?: string;
	n?: string;
	e?: string;
	crv?: string;
	x?: string;
	y?: string;
};

export type IdTokenClaims = {
	iss: string;
	sub: string;
	aud: string | string[];
	exp: number;
	iat: number;
	nonce?: string;
	azp?: string;
	auth_time?: number;
	email?: string;
	email_verified?: unknown;
	name?: string;
	given_name?: string;
	family_name?: string;
	preferred_username?: string;
	[claim: string]: unknown;
};

/** What a step-up flow carries from its authenticated start to the callback. */
export type OidcStepUpBinding = {
	userId: string;
	action: StepUpAction;
	targetUserId: string | null;
	/** SHA-256 of the session token that started the flow; the grant is bound to that session. */
	sessionHash: string;
	/** The actor's security version when the flow started (the proof's snapshot). */
	securityVersion: number;
	/** The authenticator code was verified when the flow started. */
	codeVerified: boolean;
	/** Same-origin path to return to. */
	returnTo: string;
};

/** Signed, short-lived state kept in the `__Host-ep_oidc_flow` cookie between start and callback. */
export type OidcFlowState = {
	v: 1;
	mode: "login" | "step_up";
	state: string;
	nonce: string;
	verifier: string;
	/** Same-origin path to continue at after a sign-in. */
	next: string;
	/** Adding another account (`/login?add=1`). */
	add?: boolean;
	/** Unix seconds when the flow started. */
	iat: number;
	exp: number;
	stepUp?: OidcStepUpBinding;
};

/** Signed, short-lived result the callback leaves in `__Host-ep_oidc_result` for the claim endpoint. */
export type OidcResult =
	| { v: 1; kind: "session"; userId: string; next: string; exp: number }
	| { v: 1; kind: "mfa"; userId: string; challengeToken: string; methods: string[]; next: string; add?: boolean; exp: number }
	/** Fork (rc2 L3): the account has a password and is not bound yet; the page asks for it (`/api/auth/oidc/link`). */
	| { v: 1; kind: "link"; userId: string; linkToken: string; email: string; next: string; add?: boolean; exp: number }
	| { v: 1; kind: "step_up"; userId: string; stepUpToken: string; action: StepUpAction; targetUserId: string | null; exp: number };

/** Stable error codes the callback redirects with (never provider text). */
export type OidcErrorCode =
	| "unavailable"
	| "cancelled"
	| "expired"
	| "invalid"
	| "email_unverified"
	| "no_account"
	| "account_disabled"
	| "provision_failed"
	| "provision_domain"
	| "provision_seats"
	| "second_factor_unavailable"
	| "rate_limited"
	| "wrong_account"
	| "admin_link_required"
	| "link_required"
	| "session_changed";
