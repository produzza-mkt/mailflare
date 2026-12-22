export function readStoredAttendees(attendees: string | null | undefined): string[] {
	if (!attendees) return [];
	try {
		const value: unknown = JSON.parse(attendees);
		return Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];
	} catch {
		return [];
	}
}
