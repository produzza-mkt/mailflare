import type { PluginRealtimeEvent, PluginRealtimeListener } from "./realtime-types";

let connected = false;
const listeners = new Set<PluginRealtimeListener & { pluginId: string }>();

export function subscribePluginRealtime(pluginId: string, listener: PluginRealtimeListener): () => void {
	const subscription = { ...listener, pluginId };
	listeners.add(subscription);
	listener.onConnectionChange(connected);
	return () => { listeners.delete(subscription); };
}

export function setPluginRealtimeConnected(value: boolean): void {
	if (connected === value) return;
	connected = value;
	for (const listener of listeners) listener.onConnectionChange(connected);
}

export function dispatchPluginRealtimeEvent(pluginId: string, event: PluginRealtimeEvent): void {
	for (const listener of listeners) {
		if (listener.pluginId === pluginId) listener.onEvent(event);
	}
}
