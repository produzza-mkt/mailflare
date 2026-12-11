import { awsJson, AwsError } from "@/lib/aws/client";
import { getCallerIdentity } from "@/lib/aws/sts";
import type { AwsConfig } from "@/lib/aws/aws-types";

/*
 * Fork (docs/outbound-delivery.md, "Amazon SES tenant isolation"): when several Mailflare tenants share one AWS
 * account, each can send as its own SES tenant (SES_TENANT_NAME), with its own configuration set
 * (SES_CONFIGURATION_SET). SES then keeps reputation, sending pauses and, with a tenant-scoped suppression list,
 * suppressed addresses apart. SES refuses a send naming a tenant unless the identity and configuration set are
 * associated with it, so domain setup associates them.
 */

/** SES tenant names: up to 64 letters, digits, hyphens and underscores (CreateTenant). */
const TENANT_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export type SesTenantSettings = { tenantName?: string; configurationSetName?: string };

/** The SES tenant and configuration set of this Mailflare tenant; throws on a tenant name SES would refuse. */
export function getSesTenantSettings(env: CloudflareEnv): SesTenantSettings {
	const tenantName = env.SES_TENANT_NAME?.trim() || undefined;
	const configurationSetName = env.SES_CONFIGURATION_SET?.trim() || undefined;
	if (tenantName && !TENANT_NAME.test(tenantName)) throw new Error("SES_TENANT_NAME is not a valid SES tenant name (up to 64 letters, digits, - and _)");
	return { ...(tenantName ? { tenantName } : {}), ...(configurationSetName ? { configurationSetName } : {}) };
}

const host = (config: AwsConfig) => `email.${config.region}.amazonaws.com`;
const exists = (error: unknown) => error instanceof AwsError && (error.code === "AlreadyExistsException" || error.status === 409);

/**
 * Creates the SES tenant (its suppression list scoped to the tenant) when missing and associates the domain identity
 * and the configuration set with it. Idempotent. Does nothing without SES_TENANT_NAME.
 */
export async function ensureSesTenant(env: CloudflareEnv, config: AwsConfig, hostname: string): Promise<boolean> {
	const { tenantName, configurationSetName } = getSesTenantSettings(env);
	if (!tenantName) return false;
	try {
		await awsJson({ config, service: "ses", host: host(config), path: "/v2/email/tenants", method: "POST", json: { TenantName: tenantName, SuppressionAttributes: { SuppressionScope: "TENANT" } } });
	} catch (error) {
		if (!exists(error)) throw error;
	}
	const { accountId } = await getCallerIdentity(config);
	const arn = (resource: string) => `arn:aws:ses:${config.region}:${accountId}:${resource}`;
	const resources = [arn(`identity/${hostname}`), ...(configurationSetName ? [arn(`configuration-set/${configurationSetName}`)] : [])];
	for (const resourceArn of resources) {
		try {
			await awsJson({ config, service: "ses", host: host(config), path: "/v2/email/tenants/resources", method: "POST", json: { TenantName: tenantName, ResourceArn: resourceArn } });
		} catch (error) {
			if (!exists(error)) throw error;
		}
	}
	return true;
}
