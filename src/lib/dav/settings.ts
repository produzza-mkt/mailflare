import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { appSettings } from "@/db/schema";
import { isMissingColumnError } from "@/lib/database-errors";
import { TenantSlot } from "@/lib/tenancy";

const CACHE_MS = 30_000;

export type DavSwitches = { calendar: boolean; contacts: boolean };

const OFF: DavSwitches = { calendar: false, contacts: false };
/** Per tenant with multi-tenancy: the switches are each tenant's own setting. */
const cached = new TenantSlot<{ value: DavSwitches; at: number }>();

/** Forget the cached switches, so an administrator's change shows at once in this isolate (others catch up within 30 s). */
export function clearDavEnabledCache() {
	cached.value = undefined;
}

/**
 * Which of CalDAV (calendar) and CardDAV (contacts) the administrator turned on. Both off when the row or the
 * `dav_enabled` column is missing (migration 0097 not applied yet) and on any read error, because the safe answer
 * for a protocol that accepts credentials is "off". Before migration 0115 there is one switch, so contacts follow it.
 * Cached for 30 s per isolate: this runs before authentication on every request.
 */
export async function getDavSwitches(env: CloudflareEnv): Promise<DavSwitches> {
	const now = Date.now();
	const hit = cached.value;
	if (hit && now - hit.at < CACHE_MS) return hit.value;
	let value = OFF;
	try {
		const db = getDb(env);
		try {
			const [row] = await db.select({ calendar: appSettings.davEnabled, contacts: appSettings.davContactsEnabled }).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
			if (row) value = { calendar: !!row.calendar, contacts: !!row.contacts };
		} catch (error) {
			if (!isMissingColumnError(error)) throw error;
			const [row] = await db.select({ enabled: appSettings.davEnabled }).from(appSettings).where(eq(appSettings.id, "default")).limit(1);
			if (row) value = { calendar: !!row.enabled, contacts: !!row.enabled };
		}
	} catch (error) {
		if (!isMissingColumnError(error)) console.warn("Could not read the CalDAV/CardDAV switches; treating them as off", error);
	}
	cached.value = { value, at: now };
	return value;
}

/** Whether any of calendar or contacts sync is on. */
export async function isDavEnabled(env: CloudflareEnv): Promise<boolean> {
	const { calendar, contacts } = await getDavSwitches(env);
	return calendar || contacts;
}
