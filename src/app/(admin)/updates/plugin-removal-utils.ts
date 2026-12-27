import { confirmDestructive } from "@/design-system";
import type { Translator } from "@/lib/i18n/utils";
import type { PluginOverview } from "@/lib/plugins/list-types";

export function confirmPluginDataRemoval(t: Translator, plugin: Pick<PluginOverview["plugins"][number], "name" | "dataRemoval">): Promise<boolean> {
	return confirmDestructive({
		title: t("plugins.removeDataTitle", { name: plugin.name }),
		message: t(plugin.dataRemoval === "empty" ? "plugins.removeDataRowsMessage" : "plugins.removeDataMessage", { name: plugin.name }),
		confirmLabel: t("plugins.removeData"),
		requireText: plugin.name,
	});
}
