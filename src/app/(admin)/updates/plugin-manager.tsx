"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Database, Download, Trash2, X } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Alert, Badge, Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger, Radio, Spinner } from "@/design-system";
import type { ChangePlan } from "@/lib/plugins/changes-utils";
import type { PluginOverview } from "@/lib/plugins/list-types";
import { changePlugin, fetchPlugins, fetchSave, planListChange, removePluginData, saveListChange, undoSave, type ListChangeInput } from "./plugins-api";
import type { Reviewing } from "./plugins-types";
import { confirmPluginDataRemoval } from "./plugin-removal-utils";

type Plugin = PluginOverview["plugins"][number];
export type PluginAction = { id: string; label: string; onSelect: () => void | Promise<void>; destructive?: boolean; disabled?: boolean; title?: string; icon?: ReactNode; /** Waiting in the queue for Apply. */ queued?: boolean };
/** A change that waits for Apply. install, update and remove are one save; enable and disable apply at once. */
export type QueuedChange = "install" | "update" | "remove" | "enable" | "disable";
const LIST_CHANGES: QueuedChange[] = ["install", "update", "remove"];

const POLL_MS = 5000;

/**
 * Everything the old Plugins page did, for several plugins at once: turn apps and features on and off (at once), and
 * install, update or remove them as one save (the plan is shown first, judged as a whole). `actionsFor(id)` is the
 * row of controls for one plugin; `notices` and `dialog` go once on the page.
 */
export function usePluginManager({ immediateRemoval = false } = {}) {
	const { t } = useLanguage();
	const dataRemovalHelpId = useId();
	const queryClient = useQueryClient();
	const plugins = useQuery({ queryKey: ["admin-plugins"], queryFn: fetchPlugins });
	// The last save, while its build is not live: asked again every few seconds until it is.
	const save = useQuery({ queryKey: ["plugin-save"], queryFn: fetchSave, refetchInterval: (query) => (query.state.data?.state === "running" || query.state.data?.state === "deploying" ? POLL_MS : false), retry: true });
	const saving = save.data?.state === "running" || save.data?.state === "deploying";
	const refreshAll = () => Promise.all(["admin-plugins", "plugins", "admin-system"].map((key) => queryClient.invalidateQueries({ queryKey: [key] })));
	const change = useMutation({
		mutationFn: changePlugin,
		onSuccess: (data) => {
			queryClient.setQueryData(["admin-plugins"], data);
			// The enabled list every plugin slot reads.
			return queryClient.invalidateQueries({ queryKey: ["plugins"] });
		},
	});
	const wipe = useMutation({ mutationFn: removePluginData, onSuccess: (data) => queryClient.setQueryData(["admin-plugins"], data) });
	const [reviewing, setReviewing] = useState<Reviewing | null>(null);
	const [working, setWorking] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [deployed, setDeployed] = useState(false);

	// A save that was open and is gone means the new build is live.
	const wasSaving = useRef(false);
	useEffect(() => {
		if (saving) wasSaving.current = true;
		else if (wasSaving.current && save.isSuccess && (!save.data || save.data.state === "done")) {
			wasSaving.current = false;
			setDeployed(true);
			void refreshAll();
		}
	});

	/** Prepares the confirmation without saving the change. */
	const review = async (action: ListChangeInput["action"], ids: string[]) => {
		setActionError(null);
		setDeployed(false);
		wipe.reset();
		setWorking(true);
		const request = { action, ids };
		if (immediateRemoval && action === "remove") setReviewing({ request, plan: null, keepData: {} });
		try {
			const { plan } = await planListChange(request);
			setReviewing({ request, plan, keepData: {} });
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setWorking(false);
		}
	};
	/** Keep or delete an app's data: planned again, because the answer can decide whether the change is possible. */
	const chooseData = async (id: string, keep: boolean) => {
		if (!reviewing) return;
		const keepData = { ...reviewing.keepData, [id]: keep };
		setActionError(null);
		setWorking(true);
		try {
			const { plan } = await planListChange({ ...reviewing.request, keepData });
			setReviewing({ request: reviewing.request, plan, keepData });
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setWorking(false);
		}
	};
	const confirm = async () => {
		if (!reviewing?.plan) return;
		setWorking(true);
		setActionError(null);
		try {
			const saved = await saveListChange({ ...reviewing.request, keepData: reviewing.keepData });
			queryClient.setQueryData(["plugin-save"], saved);
			if (immediateRemoval && saved.removeIds.length > 0) {
				setQueue((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !saved.removeIds.includes(id))));
			}
			setReviewing(null);
			await queryClient.invalidateQueries({ queryKey: ["plugin-save"] });
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setWorking(false);
		}
	};
	const removeDataFromReview = async (plugin: Plugin) => {
		if (!reviewing || plugin.dataCleanupBlockedBy) return;
		if (!(await confirmPluginDataRemoval(t, plugin))) return;
		setWorking(true);
		setActionError(null);
		try {
			await wipe.mutateAsync(plugin.id);
			const ids = reviewing.request.ids.filter((id) => id !== plugin.id);
			if (!ids.length) {
				setReviewing(null);
				return;
			}
			const request = { ...reviewing.request, ids };
			const keepData = { ...reviewing.keepData };
			delete keepData[plugin.id];
			setReviewing({ request, plan: null, keepData });
			const { plan } = await planListChange({ ...request, keepData });
			setReviewing({ request, plan, keepData });
		} catch (cause) {
			setActionError(cause instanceof Error ? cause.message : String(cause));
		} finally {
			setWorking(false);
		}
	};

	/** Turn on or off: applies at once, no deploy. Dependencies go first when turning on, last when turning off. */
	const switchMany = async (ids: string[], enable: boolean) => {
		setActionError(null);
		setWorking(true);
		const byId = new Map((plugins.data?.plugins ?? []).map((plugin) => [plugin.id, plugin]));
		const depth = (id: string, seen: string[] = []): number => (seen.includes(id) ? 0 : 1 + Math.max(0, ...(byId.get(id)?.requires ?? []).map((needed) => depth(needed, [...seen, id]))));
		const ordered = [...ids].sort((a, b) => (enable ? depth(a) - depth(b) : depth(b) - depth(a)));
		const failures: string[] = [];
		for (const id of ordered) {
			try {
				const data = await changePlugin({ id, action: enable ? "enable" : "disable" });
				queryClient.setQueryData(["admin-plugins"], data);
			} catch (cause) {
				failures.push(`${byId.get(id)?.name ?? id}: ${cause instanceof Error ? cause.message : String(cause)}`);
			}
		}
		await refreshAll();
		if (failures.length) setActionError(failures.join(" "));
		setWorking(false);
	};

	const [queue, setQueue] = useState<Record<string, QueuedChange>>({});
	/** Adds a change to the queue; picking the same one again takes it out. */
	const queueChange = (id: string, action: QueuedChange) => setQueue((current) => {
		const next = { ...current };
		if (next[id] === action) delete next[id];
		else next[id] = action;
		return next;
	});
	const cancelQueue = () => setQueue({});
	const queuedCount = Object.keys(queue).length;
	/** One save holds one kind of list change, so a different one waits until this is applied or cleared. */
	const queuedListChange = Object.values(queue).find((action) => LIST_CHANGES.includes(action)) ?? null;
	const applyQueue = async () => {
		const entries = Object.entries(queue);
		setQueue({});
		const ids = (action: QueuedChange) => entries.filter(([, queued]) => queued === action).map(([id]) => id);
		if (ids("enable").length) await switchMany(ids("enable"), true);
		if (ids("disable").length) await switchMany(ids("disable"), false);
		const list = LIST_CHANGES.find((action) => ids(action).length > 0);
		if (list) await review(list as ListChangeInput["action"], ids(list));
	};

	const busy = change.isPending || wipe.isPending || working;
	const error = actionError ?? change.error?.message ?? wipe.error?.message ?? null;
	const sync = plugins.data?.sync;
	const byId = new Map((plugins.data?.plugins ?? []).map((plugin) => [plugin.id, plugin]));
	const dataRemovedNotice = wipe.isSuccess && (
		<Alert tone="success" role="status">{t("plugins.dataRemoved", { name: byId.get(wipe.variables)?.name ?? wipe.variables })}</Alert>
	);

	const undo = useMutation({
		mutationFn: undoSave,
		onSuccess: (data) => {
			queryClient.setQueryData(["plugin-save"], data);
			return queryClient.invalidateQueries({ queryKey: ["plugin-save"] });
		},
	});

	const banner = (): ReactNode => {
		const status = save.data;
		const kept = status?.state === "done" ? status.keptData : [];
		if (!status || status.state === "done") return deployed || kept.length ? (
			<Alert tone={kept.length ? "warning" : "success"} role="status">
				<span>{t("plugins.save.done")} </span>
				{kept.map((line) => <p key={line} className="text-xs">{line}</p>)}
				<Button size="sm" variant="outline" onClick={() => window.location.reload()}>{t("plugins.save.reload")}</Button>
			</Alert>
		) : null;
		const run = status.runUrl ? <a href={status.runUrl} target="_blank" rel="noreferrer" className="underline">{t("plugins.save.openRun")}</a> : null;
		if (status.state === "failed") return <Alert tone="danger" role="alert"><p>{t("plugins.save.failed")} {status.detail}</p>{run}</Alert>;
		if (status.state === "manual") {
			return (
				<Alert tone="warning" role="status">
					<p>{t("plugins.save.manual")} {status.detail}</p>
					{status.removeIds.length > 0 && <p>{t("plugins.save.manualRemoval")}</p>}
					<pre className="mt-2 max-h-64 overflow-auto rounded bg-surface p-2 text-xs text-fg">{status.listFile}</pre>
					<Button className="mt-2" size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(status.listFile ?? "")}>{t("plugins.save.copy")}</Button>
				</Alert>
			);
		}
		return (
			<Alert tone="warning" role="status">
				<p className="flex items-center gap-2"><Spinner size="sm" />{t(status.state === "running" ? "plugins.save.running" : "plugins.save.deploying")}</p>
				<p className="text-xs">{status.summary.join(", ")}</p>
				{status.detail && <p className="text-xs">{status.detail}</p>}
				{run}
				{/* eslint-disable-next-line react-hooks/purity -- compares the undo time with now on each render. */}
				{status.undoAvailableAt && Date.parse(status.undoAvailableAt) <= Date.now() && (
					<div className="mt-2">
						<p className="text-xs">{t("plugins.save.stuck")}</p>
						<Button className="mt-1" size="sm" variant="outline" disabled={undo.isPending} onClick={() => undo.mutate()}>{t("plugins.save.undo")}</Button>
						{undo.error && <p className="text-xs">{undo.error.message}</p>}
					</div>
				)}
			</Alert>
		);
	};

	const notices: ReactNode = (
		<>
			{error && !(reviewing && actionError) && <Alert tone="danger" role="alert">{error}</Alert>}
			{!reviewing && dataRemovedNotice}
			{sync?.state === "failed" && <Alert tone="danger" role="alert">{t("plugins.syncFailed")} {sync.detail}</Alert>}
			{banner()}
		</>
	);

	const lines = (plan: ChangePlan) => (
		<div className="space-y-3 text-sm">
			{plan.set.length > 0 && (
				<div>
					<p className="font-medium text-fg">{t("plugins.plan.adds")}</p>
					<ul className="list-disc pl-5 text-fg-body">
						{plan.set.map((item) => (
							<li key={item.id}>
								{item.from ? t("plugins.plan.updated", { name: item.name, from: item.from, version: item.version }) : t("plugins.plan.added", { name: item.name, version: item.version })}
								{item.renamedFrom && <span className="text-fg-muted"> {t("plugins.plan.renamed", { old: item.renamedFrom })}</span>}
								{item.neededBy && <span className="text-fg-muted"> {t("plugins.plan.neededBy", { name: item.neededBy })}</span>}
							</li>
						))}
					</ul>
				</div>
			)}
			{plan.remove.length > 0 && (
				<div>
					<p className="font-medium text-fg">{t("plugins.plan.removing")}</p>
					<ul className="space-y-3 text-fg-body">
						{plan.remove.map((item) => {
							const plugin = byId.get(item.id);
							return (
								<li key={item.id}>
									{item.ownsData ? (
										<fieldset className="space-y-2" disabled={working}>
											<legend className="font-medium text-fg">{item.name}</legend>
											<label className="flex items-start gap-2">
												<Radio className="mt-1" name={`remove-${item.id}`} checked={item.keepData} onChange={() => void chooseData(item.id, true)} />
												<span>
													<span className="block font-medium">{t("plugins.plan.removeOnly")}</span>
													<span className="block text-fg-muted">{t("plugins.plan.removeOnlyDescription")}</span>
												</span>
											</label>
											<label className="flex items-start gap-2">
												<Radio className="mt-1" name={`remove-${item.id}`} checked={!item.keepData} onChange={() => void chooseData(item.id, false)} />
												<span>
													<span className="block font-medium">{t("plugins.plan.fullDelete")}</span>
													<span className="block text-fg-muted">
														{t(plugin?.dataRemoval === "empty" ? "plugins.plan.fullDeleteRows" : "plugins.plan.fullDeleteTables")}
													</span>
												</span>
											</label>
										</fieldset>
									) : (
										<span>{item.name}</span>
									)}
								</li>
							);
						})}
					</ul>
				</div>
			)}
			{plan.skipped.length > 0 && (
				<div>
					<p className="font-medium text-fg">{t("plugins.plan.skipped")}</p>
					<ul className="list-disc pl-5 text-fg-muted">{plan.skipped.map((item) => <li key={item.id}>{item.name}: {item.reason}</li>)}</ul>
				</div>
			)}
			{plan.problems.length > 0 && (
				<Alert tone="danger" role="alert">
					<p className="font-medium">{t("plugins.plan.problems")}</p>
					<ul className="list-disc pl-5">{plan.problems.map((problem) => <li key={problem}>{problem}</li>)}</ul>
				</Alert>
			)}
		</div>
	);

	const plan = reviewing?.plan ?? null;
	const savable = !!plan && plan.problems.length === 0 && (plan.set.length > 0 || plan.remove.length > 0);
	const removalIds = reviewing?.request.action === "remove" ? reviewing.request.ids : null;
	const removing = removalIds !== null;
	const dataRemovalPlugins = (removalIds ?? []).map((id) => byId.get(id)).filter((plugin): plugin is Plugin => !!plugin?.ownsData);
	const singleDataRemoval = dataRemovalPlugins.length === 1 ? dataRemovalPlugins[0] : undefined;
	const deletingData = plan?.remove.some((item) => item.ownsData && !item.keepData);
	const dialog: ReactNode = (
		<Dialog open={!!reviewing} onOpenChange={(open) => !open && !working && setReviewing(null)}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{reviewing ? t(`plugins.plan.title.${reviewing.request.action}`) : ""}</DialogTitle>
					<DialogDescription>{t(removing ? "plugins.plan.removeIntro" : "plugins.plan.intro")}</DialogDescription>
				</DialogHeader>
				{plan && lines(plan)}
				{dataRemovedNotice}
				{!plan && working && <p className="flex items-center gap-2 text-sm text-fg-muted" role="status"><Spinner size="sm" />{t("common.loading")}</p>}
				{actionError && <Alert tone="danger" role="alert">{actionError}</Alert>}
				{removing && (
					<div id={dataRemovalHelpId} className="space-y-1 text-sm text-fg-muted">
						{dataRemovalPlugins.length > 0 ? (
							<>
								<p>{t("plugins.plan.removeDataOnlyDescription")}</p>
								{dataRemovalPlugins.map((plugin) => plugin.dataCleanupBlockedBy && <p key={plugin.id}>{plugin.dataCleanupBlockedBy}</p>)}
							</>
						) : !working && <p>{t("plugins.plan.noDataToRemove")}</p>}
					</div>
				)}
				<div className="flex items-center gap-2 pt-2">
					{removing && dataRemovalPlugins.length <= 1 && (
						<Button
							size="sm"
							variant="outline"
							className="h-auto min-h-8 whitespace-normal py-1"
							aria-describedby={dataRemovalHelpId}
							disabled={working || !singleDataRemoval || !!singleDataRemoval.dataCleanupBlockedBy}
							onClick={singleDataRemoval ? () => void removeDataFromReview(singleDataRemoval) : undefined}
						>
							{t("plugins.removeData")}
						</Button>
					)}
					{dataRemovalPlugins.length > 1 && (
						<DropdownMenu>
							<DropdownMenuTrigger asChild>
								<Button size="sm" variant="outline" className="h-auto min-h-8 whitespace-normal py-1" aria-describedby={dataRemovalHelpId} disabled={working}>
									{t("plugins.removeData")}<ChevronDown size={14} className="shrink-0" />
								</Button>
							</DropdownMenuTrigger>
							<DropdownMenuContent variant="raised" align="start">
								{dataRemovalPlugins.map((plugin) => (
									<DropdownMenuItem key={plugin.id} destructive disabled={!!plugin.dataCleanupBlockedBy} onSelect={() => void removeDataFromReview(plugin)}>{plugin.name}</DropdownMenuItem>
								))}
							</DropdownMenuContent>
						</DropdownMenu>
					)}
					<Button size={removing ? "sm" : "default"} className="ms-auto" variant="outline" disabled={working} onClick={() => setReviewing(null)}>{t("conflicts.cancel")}</Button>
					<Button size={removing ? "sm" : "default"} className={removing ? "h-auto min-h-8 whitespace-normal py-1" : undefined} variant={removing ? "destructive" : "default"} disabled={!savable || working} onClick={() => void confirm()}>
						{t(deletingData ? "plugins.plan.confirmFullDelete" : removing ? "plugins.plan.confirmRemoval" : "plugins.plan.confirm")}
					</Button>
				</div>
			</DialogContent>
		</Dialog>
	);

	/** The details the Plugins page showed under a name: what to fix, permissions, what it needs and what uses it. */
	const details = (id: string): ReactNode => {
		const plugin = byId.get(id);
		if (!plugin) return null;
		return (
			<>
				{plugin.needsRedeploy && <Badge>{t("plugins.needsRedeploy")}</Badge>}
				{plugin.missing.length > 0 && (
					<Alert tone="warning">
						<p className="font-medium">{t("plugins.missing")}</p>
						{plugin.missing.map((message) => <p key={message}>{message}</p>)}
					</Alert>
				)}
				{plugin.capabilities.length > 0 && <p className="truncate text-sm text-fg-muted">{t("plugins.permissions")}: {plugin.capabilities.join(", ")}</p>}
				{plugin.requires.length > 0 && <p className="truncate text-sm text-fg-muted">{t("plugins.requires")}: {plugin.requires.join(", ")}</p>}
			</>
		);
	};

	/** What the item menu offers for one plugin: on/off, remove or install, remove data. Empty for an id the plugin list does not know. */
	const actionsFor = (id: string): PluginAction[] => {
		const plugin: Plugin | undefined = byId.get(id);
		if (!plugin) return [];
		const list: PluginAction[] = [];
		if (plugin.inBuild && (plugin.kind === "feature" || plugin.kind === "app")) {
			list.push({ id: "toggle", icon: plugin.enabled ? <X size={18} /> : <Check size={18} />, label: t(plugin.enabled ? "system.action.disable" : "system.action.enable"), disabled: busy || !!plugin.required, queued: queue[plugin.id] === (plugin.enabled ? "disable" : "enable"), onSelect: () => queueChange(plugin.id, plugin.enabled ? "disable" : "enable") });
		}
		if (plugin.inBuild) list.push({ id: "remove", icon: <Trash2 size={18} />, label: t("plugins.remove"), destructive: true, disabled: busy || saving || (!!plugin.removalBlockedBy && !plugin.removalBlockedUnlessDataKept) || (!!queuedListChange && queuedListChange !== "remove"), queued: queue[plugin.id] === "remove", title: plugin.removalBlockedBy ?? undefined, onSelect: () => immediateRemoval ? review("remove", [plugin.id]) : queueChange(plugin.id, "remove") });
		else list.push({ id: "install", icon: <Download size={18} />, label: t("plugins.install"), disabled: busy || saving || (!!queuedListChange && queuedListChange !== "install"), queued: queue[plugin.id] === "install", onSelect: () => queueChange(plugin.id, "install") });
		if (plugin.ownsData) {
			list.push({
				id: "remove-data",
				icon: <Database size={18} />,
				label: t("plugins.removeData"),
				destructive: true,
				disabled: busy || !!plugin.dataCleanupBlockedBy,
				title: plugin.dataCleanupBlockedBy ?? undefined,
				onSelect: async () => {
					if (!(await confirmPluginDataRemoval(t, plugin))) return;
					wipe.mutate(plugin.id);
				},
			});
		}
		return list;
	};

	return { actionsFor, details, notices, dialog, review, switchMany, busy, saving, queue, queuedCount, queuedListChange, queueChange, cancelQueue, applyQueue };
}
