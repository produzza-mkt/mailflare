export type AuthActivityAction =
	| "auth.login"
	| "auth.logout"
	| "auth.mfa_verified"
	| "auth.password_reset"
	| "auth.device_login"
	| "auth.phone_link_created"
	| "auth.phone_login"
	| "auth.other_sessions_ended"
	| "auth.passkey_verified"
	| "auth.passkey_setup"
	| "auth.passkey_added"
	| "auth.passkey_removed"
	| "auth.passkey_renamed"
	| "auth.password_set"
	| "auth.password_changed"
	| "auth.login_email_changed"
	| "auth.password_removed"
	| "auth.recovery_started"
	| "auth.recovery_completed"
	| "auth.admin_recovery_created"
	| "auth.admin_password_reset"
	| "auth.app_password_created"
	| "auth.app_password_revoked"
	| "auth.oidc_login"
	| "auth.oidc_linked"
	| "auth.oidc_unlinked";

export type AuthActivityMetadata = {
	ipAddress: string;
	city: string | null;
	country: string | null;
	device: string;
	platform: string;
	userAgent: string;
};
