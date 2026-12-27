/** Why a single sign-on attempt was refused. Fixed words only: nothing from the provider or the browser is ever passed on. */
export const OIDC_REASONS = [
	"discovery",
	"token_exchange",
	"id_token",
	"claims",
	"unlinked",
	"disabled",
	"session",
	"conflict",
	"idp_error",
	"rate_limited",
	"state",
	"internal",
	"stale_login",
	"other_identity",
] as const;

export type OidcReason = (typeof OIDC_REASONS)[number];

/** The reason word from a query value, or null when it is not one of ours. */
export function readOidcReason(value: unknown): OidcReason | null {
	return typeof value === "string" && (OIDC_REASONS as readonly string[]).includes(value) ? (value as OidcReason) : null;
}

/** Adds `reason=` to an app path that may already have a query. */
export function withOidcReason(path: string, reason: OidcReason): string {
	return `${path}${path.includes("?") ? "&" : "?"}reason=${reason}`;
}
