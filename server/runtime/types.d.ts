import type { Mailer } from "./mailer";
import type { InProcessQueue, openQueueStore } from "./queue";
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
	/** The file the three queues share, for closing it with the runtime. */
	queueStore: ReturnType<typeof openQueueStore>;
	realtime: RealtimeHubRegistry;
};
