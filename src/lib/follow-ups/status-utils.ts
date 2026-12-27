import { inArray } from "drizzle-orm";
import type { AppDatabase } from "@/db";
import { followUps } from "@/db/schema";
import { D1_MAX_BOUND_PARAMETERS } from "@/lib/db-params";

// Each update binds the status in addition to the IDs.
const IDS_PER_UPDATE = D1_MAX_BOUND_PARAMETERS - 1;

export async function updateReminderStatuses(db: AppDatabase, ids: string[], status: "due" | "replied"): Promise<void> {
	for (let offset = 0; offset < ids.length; offset += IDS_PER_UPDATE) {
		const batch = ids.slice(offset, offset + IDS_PER_UPDATE);
		await db.update(followUps).set({ status }).where(inArray(followUps.id, batch));
	}
}
