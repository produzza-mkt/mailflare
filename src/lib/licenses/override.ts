import type { LicensePlan } from "./types";

/** `MAILFLARE_LICENSE_PLAN=team|pro` keeps the installation on that plan without Paymug or a license row. */
export function getLicensePlanOverride(env: CloudflareEnv): Exclude<LicensePlan, "community"> | null {
	const value = env.MAILFLARE_LICENSE_PLAN?.trim().toLowerCase();
	return value === "team" || value === "pro" ? value : null;
}
