import catalogJson from "@/plugins/catalog.json";
import type { PluginCatalog } from "./list-types";

const catalog = catalogJson as unknown as PluginCatalog;

/** Tables in `mailflare.tables`, including those of switched-off plugins. Safe in the browser. */
export function appOwnedTables(): Set<string> {
	return new Set(catalog.available.flatMap((plugin) => plugin.tables ?? []));
}

/** Name of the plugin that owns a table, or null for a core table. */
export function ownerOfTable(table: string): string | null {
	return catalog.available.find((plugin) => plugin.tables?.includes(table))?.id ?? null;
}

/** Tables defined in plugin packages, ordered by plugin dependencies and each manifest's table order. */
export function pluginOwnedTableOrder(): string[] {
	return catalog.pluginTableOrder ?? [];
}
