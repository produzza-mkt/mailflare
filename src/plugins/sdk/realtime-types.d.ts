export type PluginRealtimeEvent = { type: string; data?: unknown };

export type PluginRealtimeListener = {
	onEvent: (event: PluginRealtimeEvent) => void;
	onConnectionChange: (connected: boolean) => void;
};
