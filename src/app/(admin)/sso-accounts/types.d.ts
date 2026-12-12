export type UncoveredReason = "unbound" | "unmonitored" | "no_refresh_token" | "primary_admin_exempt" | "offboarding_disabled";

/** One row of `uncovered` in GET /api/admin/oidc/accounts. */
export type UncoveredAccount = {
	userId: string;
	email: string;
	isPrimaryAdmin: boolean;
	reason: UncoveredReason;
};

/** The part of GET /api/admin/oidc/accounts this page reads. */
export type OidcAccountsResponse = {
	oidc: boolean;
	accounts: { userId: string }[];
	uncovered: UncoveredAccount[] | null;
};

export type SsoAccountsData = {
	oidcEnabled: boolean;
	unlinked: UncoveredAccount[];
};

export type BindErrorKind = "verification" | "conflict" | "not_found" | "rate_limited" | "invalid" | "failed";
