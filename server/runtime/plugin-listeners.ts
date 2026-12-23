import { activePlugins } from "@/lib/apps/registers";
import { buildPlugins } from "@/lib/plugins/host";
import type { MailTenantResolver } from "../tenancy/mail-scope";

const SERVICE = "server.listener.v1";
type Start = (context: { env: CloudflareEnv; tenantFor?: MailTenantResolver }) => Promise<() => Promise<void>>;

/**
 * Network listeners that plugins add to the self-hosted server (mail protocols). A plugin offers the service
 * `server.listener.v1`: a function that starts them and returns the way to stop them. One that fails to start is
 * logged and never stops the others or the server.
 *
 * With multi-tenancy on, `tenantFor` routes a login to its tenant and `env` belongs to nobody. Whether the plugin is
 * switched on is each tenant's choice, so it is asked per login instead of once at start.
 */
export async function startPluginListeners(env: CloudflareEnv, tenantFor?: MailTenantResolver): Promise<() => Promise<void>> {
	const stops: Array<() => Promise<void>> = [];
	const offers = (item: ReturnType<typeof buildPlugins>[number]) => !!item.registers?.services?.[SERVICE];
	for (const plugin of tenantFor ? buildPlugins().filter(offers) : await activePlugins(env, offers)) {
		const forPlugin: MailTenantResolver | undefined = tenantFor && (async (address) => {
			const scope = await tenantFor(address);
			if (!scope) return null;
			const active = await scope.run(() => activePlugins(scope.env, (item) => item.id === plugin.id));
			return active.length ? scope : null;
		});
		try {
			stops.push(await (plugin.registers!.services![SERVICE] as Start)({ env, ...(forPlugin ? { tenantFor: forPlugin } : {}) }));
		} catch (error) {
			console.error(`The listeners of ${plugin.id} failed to start`, error);
		}
	}
	return async () => void (await Promise.allSettled(stops.map((stop) => stop())));
}
