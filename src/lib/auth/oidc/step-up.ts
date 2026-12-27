import { findIdentity } from "@/lib/auth/oidc/identities";
import type { OidcReason } from "@/lib/auth/oidc/reasons";

/** Clock difference tolerated between the provider and this server. */
const CLOCK_SKEW_SECONDS = 30;

export type StepUpRefusal = "stale_login" | "other_identity";

/**
 * Whether the provider's answer proves this user signed in again, for this attempt. `prompt=login` and
 * `max_age=0` are only requests, so a missing or old `auth_time` is a refusal: a live provider session proves nothing.
 */
export async function checkReauthentication(
	env: CloudflareEnv,
	input: { userId: string; issuer: string; subject: string; authTime?: number; startedAt: Date },
): Promise<StepUpRefusal | null> {
	const identity = await findIdentity(env, input.issuer, input.subject);
	if (identity?.user.id !== input.userId) return "other_identity";
	const earliest = Math.floor(input.startedAt.getTime() / 1000) - CLOCK_SKEW_SECONDS;
	const latest = Math.floor(Date.now() / 1000) + CLOCK_SKEW_SECONDS;
	if (input.authTime === undefined || !(input.authTime >= earliest && input.authTime <= latest)) return "stale_login";
	return null;
}

const PAGE = "/sso-confirmed";

/** `flow` is the attempt's already spent state: it only tells the waiting tab which answer is its own. */
export function stepUpDone(ticket: string, flow: string): string {
	return `${PAGE}#${new URLSearchParams({ ticket, flow })}`;
}

export function stepUpFailed(reason: OidcReason, flow: string): string {
	return `${PAGE}#${new URLSearchParams({ error: reason, flow })}`;
}
