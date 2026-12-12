import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { isTenancyEnabled, tenantOwnsMailDomain } from "@/lib/tenancy";

/**
 * Fork rc2 (M10), multi-tenancy only: a domain row the registry does not give to the current tenant (restored from a
 * backup, left by a version where the runtime reserved what its database listed) is marked `error`, so the domain
 * page shows it as not working. Mail is not routed to it (inbound and logins follow the registry) and the send path
 * refuses it whatever the row says (`getOutboundProviderConfig`). Run after a restore and when a runtime opens.
 * Returns the host names it disabled. No-op with tenancy off.
 */
export async function disableUnassignedDomains(env: CloudflareEnv): Promise<string[]> {
	if (!isTenancyEnabled()) return [];
	const db = getDb(env);
	const rows = await db.select({ id: domains.id, hostname: domains.hostname }).from(domains);
	const disabled: string[] = [];
	for (const row of rows) {
		if (tenantOwnsMailDomain(row.hostname)) continue;
		await db.update(domains).set({ status: "error" }).where(eq(domains.id, row.id));
		disabled.push(row.hostname);
	}
	if (disabled.length) console.warn(`Mail domains not assigned to this tenant by the operator, disabled: ${disabled.join(", ")} (tenancy-cli domain add assigns one)`);
	return disabled;
}
