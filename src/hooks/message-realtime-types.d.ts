import type { PluginRealtimeEvent } from "@/plugins/sdk/realtime-types";

export type RealtimeNotification = {
	type?: string;
	revision?: string;
	changed?: boolean;
	draftId?: string;
	mailboxId?: string;
	pluginId?: string;
	event?: PluginRealtimeEvent;
};

export interface NewMessageEvent {
	from: string;
	fromName: string | null;
	mailboxId: string;
	messageId: string;
	subject: string | null;
	/** Set for bulk mail the server filed as a promotion. */
	category?: "promotions";
	type: "new_message";
}

export interface MessageRealtimeState {
	dismissNotification: () => void;
	notification: NewMessageEvent | null;
}

export type RealtimeChannelMessage =
	| { type: "status"; connected: boolean }
	| { type: "status_request" }
	| { type: "notification"; payload: string }
	| { type: "refresh"; detail?: Record<string, unknown> };
