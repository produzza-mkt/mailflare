import { activePlugins } from "@/lib/apps/registers";

const SERVICE = "server.listener.v1";
type Start = (context: { env: CloudflareEnv }) => Promise<() => Promise<void>>;

/**
 * Network listeners that plugins add to the self-hosted server (mail protocols). A plugin offers the service
 * `server.listener.v1`: a function that starts them and returns the way to stop them. One that fails to start is
 * logged and never stops the others or the server.
 */
export async function startPluginListeners(env: CloudflareEnv): Promise<() => Promise<void>> {
	const stops: Array<() => Promise<void>> = [];
	for (const plugin of await activePlugins(env, (item) => !!item.registers?.services?.[SERVICE])) {
		try {
			stops.push(await (plugin.registers!.services![SERVICE] as Start)({ env }));
		} catch (error) {
			console.error(`The listeners of ${plugin.id} failed to start`, error);
		}
	}
	return async () => void (await Promise.allSettled(stops.map((stop) => stop())));
}
