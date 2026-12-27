import type { LicenseStatus } from "./types";

/** `MAILFLARE_LICENSE_PLAN=team|pro` keeps the installation on that plan, without seat limit, a license row or Paymug. */
export function getLicenseOverride(env: CloudflareEnv): LicenseStatus | null {
	const plan = env.MAILFLARE_LICENSE_PLAN?.trim().toLowerCase();
	if (plan !== "team" && plan !== "pro") return null;
	return { plan, state: "active", features: [], seatLimit: null, instanceId: "environment", instanceUrl: null, active: true, activatedAt: null, validatedAt: null };
}
