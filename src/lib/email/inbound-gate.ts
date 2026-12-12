/**
 * Process-local guards for `/api/inbound` (RC2 M9, B6).
 *
 * - Body slots: the route holds a request body in memory before the HMAC can be checked, so the number of such
 *   unauthenticated bodies in flight is capped. The cap is `INBOUND_MAX_UNAUTH_BODIES` (default 8, so at most
 *   8 x 25 MiB = 200 MiB), and a request over it is refused with 429 before its body is read.
 *   The cap only bounds memory; it does not stop slow uploads from holding every slot (rc2 F2, M9). That depends on
 *   the proxy in front (Traefik): it must buffer the request body before passing it on, and limit requests in flight
 *   on `/api/inbound`, so that a slow client never reaches the process holding a slot. See docs/deploy-docker.md.
 * - Replay claims: the "seen" marker is a bucket object, and the bucket has no conditional write. A claim taken
 *   synchronously in this process makes check-then-write atomic between concurrent requests of one process,
 *   which is the self-hosted deployment (one process per instance).
 */
const DEFAULT_MAX_UNAUTH_BODIES = 8;

let activeBodies = 0;
const claimedMarkers = new Set<string>();

function maxUnauthBodies(): number {
	const raw = typeof process !== "undefined" ? process.env?.INBOUND_MAX_UNAUTH_BODIES?.trim() : undefined;
	const value = raw ? Number(raw) : NaN;
	return Number.isInteger(value) && value > 0 ? value : DEFAULT_MAX_UNAUTH_BODIES;
}

/** Takes a slot for an unauthenticated body, or `null` when the process is already at the cap. Call `release` once. */
export function acquireInboundBodySlot(): (() => void) | null {
	if (activeBodies >= maxUnauthBodies()) return null;
	activeBodies += 1;
	let released = false;
	return () => {
		if (released) return;
		released = true;
		activeBodies -= 1;
	};
}

/** Claims a replay marker for the duration of one request; `false` when another request holds it. */
export function claimReplayMarker(key: string): (() => void) | null {
	if (claimedMarkers.has(key)) return null;
	claimedMarkers.add(key);
	return () => { claimedMarkers.delete(key); };
}
