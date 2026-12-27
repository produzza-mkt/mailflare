"use client";

import { useState } from "react";
import { Check, ChevronRight, Copy, LoaderCircle, Pencil, RefreshCw } from "@/components/icons";
import { useLanguage } from "@/components/language-provider";
import { Button, IconButton, Textarea, Tooltip } from "@/design-system";
import type { Translator } from "@/lib/i18n/utils";
import { cn } from "@/lib/utils";
import type { AgentTurnProps } from "./types";
import { agentChatTime, agentMessageText, formatAgentDuration, groupAgentActivity, stripMarkdownTables, withSheetsSelection } from "./utils";
import { AgentDraftActions, AgentPendingActions, AgentThinking, AgentToolActivity, AgentToolGroup } from "./tool-activity";
import { AgentMarkdown } from "./markdown";
import { EmailBatchCard } from "./email-batch-card";

function timeLabel(iso: string | undefined, t: Translator) {
	const time = agentChatTime(iso);
	if (!time) return null;
	if (time.kind === "now") return { label: t("agent.message.justNow"), full: time.full };
	if (time.kind === "minutes") return { label: t(time.n === 1 ? "agent.message.minuteAgo" : "agent.message.minutesAgo", { n: time.n ?? 0 }), full: time.full };
	if (time.kind === "hours") return { label: t(time.n === 1 ? "agent.message.hourAgo" : "agent.message.hoursAgo", { n: time.n ?? 0 }), full: time.full };
	return { label: time.full, full: time.full };
}

/** Time and the buttons under a message. The row keeps its height while hidden, so the chat does not jump. */
function MessageActions({ align, when, text, busy, canRewrite, onEdit, onRegenerate }: { align: "start" | "end"; when?: string; text: string; busy: boolean; canRewrite?: boolean; onEdit?: () => void; onRegenerate?: () => void }) {
	const { t } = useLanguage();
	const [copied, setCopied] = useState(false);
	const time = timeLabel(when, t);
	const saved = canRewrite !== false;
	const copy = () => {
		if (!text) return;
		void navigator.clipboard.writeText(text).then(() => {
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		}).catch(() => undefined);
	};
	return (
		<div className={cn("flex h-7 items-center gap-0.5", align === "end" ? "justify-end" : "justify-start", busy ? "pointer-events-none opacity-0" : "opacity-0 transition-opacity group-hover/message:opacity-100 group-focus-within/message:opacity-100 [@media(hover:none)]:opacity-100")}>
			{time && <span className="px-1 text-xs text-fg-muted" title={time.full}>{time.label}</span>}
			<Tooltip label={copied ? t("agent.message.copied") : t("agent.message.copy")}><IconButton aria-label={copied ? t("agent.message.copied") : t("agent.message.copy")} className="p-1" disabled={!text} onClick={copy}>{copied ? <Check size={14} /> : <Copy size={14} />}</IconButton></Tooltip>
			{onEdit && <Tooltip label={saved ? t("agent.message.edit") : t("agent.message.editLater")}><IconButton aria-label={t("agent.message.edit")} className="p-1" disabled={busy || !saved} onClick={onEdit}><Pencil size={14} /></IconButton></Tooltip>}
			{onRegenerate && <Tooltip label={t("agent.message.regenerate")}><IconButton aria-label={t("agent.message.regenerate")} className="p-1" disabled={busy || !saved} onClick={onRegenerate}><RefreshCw size={14} /></IconButton></Tooltip>}
		</div>
	);
}

export function AgentTurnView({ turn, draftActions, onOpenDraft, onApproveDraft, onApproveAction, onUpdateItem, approvingId, busy = false, onRewrite }: AgentTurnProps) {
	const { t } = useLanguage();
	const [workOpen, setWorkOpen] = useState(turn.running);
	const [prevRunning, setPrevRunning] = useState(turn.running);
	const [editing, setEditing] = useState(false);
	const [draft, setDraft] = useState("");
	if (turn.running !== prevRunning) {
		setPrevRunning(turn.running);
		setWorkOpen(turn.running);
		if (turn.running) setEditing(false);
	}
	const turnDraftActions = draftActions.filter((action) => turn.activity.some((item) => item.id === action.messageId));
	// Thinking is kept for the model and left out of the chat.
	const activity = turn.activity.filter((item) => item.role !== "reasoning");
	const groups = groupAgentActivity(activity);
	const waiting = turn.running && !turn.writing && !activity.some((item) => item.toolState === "running");
	const hasBatch = activity.some((item) => item.role === "tool" && item.toolName === "propose_emails");
	const answer = hasBatch && turn.assistant?.content ? stripMarkdownTables(turn.assistant.content) : turn.assistant?.content;
	const userText = turn.user ? agentMessageText(turn.user.content) : "";
	const saved = !!turn.user && turn.user.id.startsWith("chat_");
	const rewrite = (mode: "edit" | "regenerate", text?: string) => {
		if (!turn.user || !saved || busy) return;
		setEditing(false);
		onRewrite?.(turn.user, mode, text);
	};
	const workContent = <div className="mt-3 space-y-3">
		{groups.map((group) => {
			const item = group[0]!;
			if (item.role === "note") return <AgentMarkdown key={item.id} content={item.content} />;
			return group.length > 1 ? <AgentToolGroup key={`${item.id}:group`} items={group} /> : <AgentToolActivity key={item.id} item={item} />;
		})}
		{waiting && <AgentThinking content="" running />}
	</div>;
	const showWork = turn.running || activity.length > 0;
	return <div className="space-y-3 py-2">
		{turn.user && (editing || userText) && <div className={cn("group/message ml-auto flex max-w-[90%] flex-col items-end", editing ? "w-full" : "w-fit")}>
			{editing ? <form className="w-full space-y-2" onSubmit={(event) => { event.preventDefault(); const next = draft.trim(); if (!next || next === userText) { setEditing(false); return; } rewrite("edit", withSheetsSelection(next, turn.user!.content)); }}>
				<Textarea value={draft} onChange={(event) => setDraft(event.target.value)} rows={3} maxLength={Math.max(1, 4_000 - withSheetsSelection("", turn.user?.content ?? "").length)} aria-label={t("agent.message.edit")} autoFocus className="min-h-16 rounded-2xl bg-accent-selected" />
				<div className="flex justify-end gap-2"><Button type="button" size="sm" variant="outline" onClick={() => setEditing(false)}>{t("common.cancel")}</Button><Button type="submit" size="sm" disabled={!draft.trim()}>{t("agent.message.update")}</Button></div>
			</form> : <div className="whitespace-pre-wrap break-words rounded-2xl bg-blue-100/65 px-4 py-3 text-sm leading-relaxed text-fg">{userText}</div>}
			{!editing && userText && <MessageActions align="end" when={turn.user.createdAt} text={userText} busy={busy || turn.running} canRewrite={saved} onEdit={() => { setDraft(userText); setEditing(true); }} onRegenerate={() => rewrite("regenerate")} />}
		</div>}
		{(turn.assistant || activity.length > 0) && <div className="space-y-3">
			{showWork && (turn.running ? workContent : <details open={workOpen} onToggle={(event) => setWorkOpen(event.currentTarget.open)} className="group/process"><summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 py-1 text-sm text-fg-muted [&::-webkit-details-marker]:hidden"><span>{turn.durationMs !== null ? t("agent.turn.workedFor", { duration: formatAgentDuration(turn.durationMs) }) : t("agent.turn.workDetails")}</span><ChevronRight size={14} className="shrink-0 transition-transform group-open/process:rotate-90" aria-hidden="true" /></summary>{workContent}</details>)}
			<div className="group/message">
				{answer && <AgentMarkdown content={answer} />}
				{turn.running && turn.writing && <p role="status" className="flex items-center gap-2 text-sm text-fg-muted"><LoaderCircle size={14} className="shrink-0 animate-spin motion-reduce:animate-none" aria-hidden="true" />{t("agent.turn.working")}</p>}
				{turn.assistant?.error && <p role="alert" className="break-words text-sm leading-relaxed text-danger">{turn.assistant.error}</p>}
				{!turn.running && turn.assistant && <MessageActions align="start" when={turn.assistant.createdAt} text={answer ?? ""} busy={busy} />}
			</div>
			{activity.filter((item) => item.role === "tool" && item.toolName === "propose_emails").map((item) => <EmailBatchCard key={`${item.id}:emails`} item={item} onUpdate={onUpdateItem} />)}
			{turnDraftActions.map((action) => <AgentDraftActions key={action.draftId} action={action} onOpenDraft={onOpenDraft} onApproveDraft={onApproveDraft} approvingId={approvingId} />)}
			{activity.filter((item) => item.role === "tool").map((item) => <AgentPendingActions key={`${item.id}:actions`} item={item} onApproveAction={onApproveAction} approvingId={approvingId} />)}
		</div>}
	</div>;
}
