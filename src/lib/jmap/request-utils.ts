import { invalidArguments, JmapError } from "./errors";
import type { JmapInvocation } from "./types";

export function isArgumentObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function responseMap<T>(): Record<string, T> {
	return Object.create(null);
}

export function validateSetArguments(args: Record<string, unknown>): void {
	for (const key of ["create", "update"]) {
		if (args[key] != null && !isArgumentObject(args[key])) throw invalidArguments(`${key} must be an object`);
	}
	if (args.destroy != null && (!Array.isArray(args.destroy) || args.destroy.some((id) => typeof id !== "string"))) {
		throw invalidArguments("destroy must be an array of ids");
	}
}

export function validateEmailQueryArguments(args: Record<string, unknown>): void {
	const { sort } = args;
	if (sort != null && (!Array.isArray(sort) || sort.some((item) => !isArgumentObject(item) || typeof item.property !== "string"))) {
		throw invalidArguments("sort must be an array of comparators");
	}
	for (const key of ["position", "limit", "anchorOffset"]) {
		const value = args[key];
		if (value != null && (typeof value !== "number" || !Number.isInteger(value))) throw invalidArguments(`${key} must be an integer`);
	}
}

function resolvePointer(value: unknown, segments: string[], start = 0): unknown {
	let current = value;
	for (let index = start; index < segments.length; index += 1) {
		const segment = segments[index];
		if (segment === "*" && Array.isArray(current)) {
			return current.flatMap((item) => {
				const resolved = resolvePointer(item, segments, index + 1);
				return Array.isArray(resolved) ? resolved : [resolved];
			});
		}
		if (Array.isArray(current) && !/^(0|[1-9][0-9]*)$/.test(segment)) {
			throw new JmapError("invalidResultReference", "The array index is invalid");
		}
		if (current === null || typeof current !== "object" || !Object.hasOwn(current, segment)) {
			throw new JmapError("invalidResultReference", "The result path does not exist");
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

export function resolveReferences(args: Record<string, unknown>, responses: JmapInvocation[]): Record<string, unknown> {
	const resolved = responseMap<unknown>();
	for (const [key, value] of Object.entries(args)) {
		if (!key.startsWith("#")) {
			resolved[key] = value;
			continue;
		}
		if (Object.hasOwn(args, key.slice(1))) throw invalidArguments("An argument cannot also be a result reference");
		if (!isArgumentObject(value) || typeof value.resultOf !== "string" || typeof value.name !== "string"
			|| typeof value.path !== "string" || (value.path !== "" && !value.path.startsWith("/")) || /~(?![01])/.test(value.path)) {
			throw new JmapError("invalidResultReference", "Invalid result reference");
		}
		const source = responses.find(([, , callId]) => callId === value.resultOf);
		if (!source || source[0] !== value.name) throw new JmapError("invalidResultReference", "The referenced response does not exist");
		const segments = value.path === "" ? [] : value.path.slice(1).split("/").map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
		resolved[key.slice(1)] = resolvePointer(source[1], segments);
	}
	return resolved;
}

export function resolveCreatedIds(args: Record<string, unknown>, createdIds: Record<string, string>): Record<string, unknown> {
	const walk = (value: unknown): unknown => {
		if (typeof value === "string" && value.startsWith("#") && Object.hasOwn(createdIds, value.slice(1))) {
			return createdIds[value.slice(1)];
		}
		if (Array.isArray(value)) return value.map(walk);
		if (isArgumentObject(value)) return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, walk(entry)]));
		return value;
	};
	return walk(args) as Record<string, unknown>;
}

/** `decodeURIComponent` that reports a malformed escape (a bare `%`) as null instead of throwing. */
export function tryDecodeURIComponent(value: string): string | null {
	try {
		return decodeURIComponent(value);
	} catch {
		return null;
	}
}

/** EventSource poll interval in seconds: default 30, minimum 10, and never NaN or infinite. */
export function parsePingSeconds(raw: string | null): number {
	const value = Number(raw || 30);
	return Number.isFinite(value) ? Math.max(value, 10) : 30;
}
