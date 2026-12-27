import type { ChangePlan } from "@/lib/plugins/changes-utils";
import type { ListChangeInput } from "./plugins-api";

export type { PluginOverview } from "@/lib/plugins/list-types";

export type Reviewing = { request: ListChangeInput; plan: ChangePlan | null; keepData: Record<string, boolean> };
