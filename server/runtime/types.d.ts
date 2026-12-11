import type { Mailer } from "./mailer";
import type { InProcessQueue, QueueStore } from "./queue";
import type { RealtimeHubRegistry } from "./realtime";
import type { SqliteDatabase } from "./sqlite-database";

export type NodeRuntime = {
	env: CloudflareEnv;
	dataDir: string;
	/** The local SQLite file; absent when DATABASE_URL selects an external database. */
	database?: SqliteDatabase;
	mailer: Mailer;
	inboundQueue: InProcessQueue;
	outboundQueue: InProcessQueue;
	agentQueue: InProcessQueue;
	/** `<dataDir>/queue.sqlite`, shared by the three queues. */
	queueStore: QueueStore;
	realtime: RealtimeHubRegistry;
};
