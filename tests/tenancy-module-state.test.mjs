import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanModuleState } from "./helpers/module-state-scan.mjs";

// Multi-tenancy runs every tenant in one process, so module-level state is shared by all of them unless it is keyed
// by tenant. Every such declaration must be classified in server/tenancy/module-state.tsv: an upstream sync that adds
// a cache fails here until someone decides whether it is per tenant (docs/multi-tenancy.md, "Module-level state").

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const CLASSES = new Set(["tenant", "env-keyed", "shared", "process", "immutable", "browser"]);

function readList() {
	const entries = new Map();
	for (const [index, line] of readFileSync(join(root, "server/tenancy/module-state.tsv"), "utf8").split(/\r?\n/).entries()) {
		if (!line.trim() || line.startsWith("#")) continue;
		const [file, name, cls, reason] = line.split("\t");
		assert.ok(file && name && cls && reason?.trim(), `module-state.tsv line ${index + 1} needs file, name, class and reason`);
		assert.ok(CLASSES.has(cls), `module-state.tsv line ${index + 1}: unknown class "${cls}"`);
		const key = `${file}\t${name}`;
		assert.ok(!entries.has(key), `module-state.tsv lists ${file} ${name} twice`);
		entries.set(key, { cls, reason });
	}
	return entries;
}

const found = scanModuleState(root);
const listed = readList();

test("every module-level cache, singleton and let in src/ and server/ is classified for multi-tenancy", () => {
	const missing = found.filter((item) => !listed.has(`${item.file}\t${item.name}`)).map((item) => `${item.file}\t${item.name}\t(${item.kind}: ${item.text.replace(/\s+/g, " ").slice(0, 80)})`);
	assert.deepEqual(missing, [], `Unclassified module-level state. Decide if it must be per tenant (TenantMap/TenantSet/TenantSlot from @/lib/tenancy) and add a line to server/tenancy/module-state.tsv:\n${missing.join("\n")}`);
});

test("the classification lists nothing that is gone from the source", () => {
	const present = new Set(found.map((item) => `${item.file}\t${item.name}`));
	const stale = [...listed.keys()].filter((key) => !present.has(key));
	assert.deepEqual(stale, [], `Remove these lines from server/tenancy/module-state.tsv:\n${stale.join("\n")}`);
});

test("entries classified per tenant really are tenant-scoped", () => {
	const byKey = new Map(found.map((item) => [`${item.file}\t${item.name}`, item]));
	for (const [key, entry] of listed) {
		if (entry.cls !== "tenant") continue;
		const item = byKey.get(key);
		if (item) assert.match(item.kind, /^new Tenant(Map|Set|Slot)$/, `${key.replace("\t", " ")} is classified "tenant" but is declared as ${item.kind}`);
	}
});

test("the scanner sees the shapes it is meant to catch", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
	const dir = mkdtempSync(join(root, "node_modules", "mailflare-scan-"));
	try {
		mkdirSync(join(dir, "src"));
		writeFileSync(join(dir, "src", "a.ts"), [
			"const fixed = new Set([1, 2]);",
			"let counter = 0;",
			"export const cache = new Map<string, number>();",
			"const store = createStore();",
			"const enc = new TextEncoder();",
			"const schema = z.object({});",
			"globalThis.__thing = 1;",
			"function f() { const inner = new Map(); return inner; }",
		].join("\n"));
		const names = scanModuleState(dir, ["src"]).map((item) => item.name).sort();
		assert.deepEqual(names, ["cache", "counter", "fixed", "globalThis.__thing", "store"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
