"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { ChevronDown, ChevronRight, Tag } from "@/components/icons";
import { readStorage, writeStorage } from "@/components/reorderable-list-utils";
import { folderTreeHas, folderTreeUnread } from "@/lib/folders/tree";
import type { FolderTreeNode } from "@/lib/folders/tree";

const INDENT_PX = 14;

type Props<T> = {
	nodes: FolderTreeNode<T>[];
	/** Where this menu remembers what is open. */
	storageKey: string;
	counts: Record<string, { unread: number } | undefined>;
	activeId?: string;
	/** Row of a real label; `count` includes what is under it while it is closed. */
	renderFolder: (folder: T, label: string, count: number) => ReactNode;
	/** Padding and gap of the caller's rows, so a parent that is not a label lines up with them. */
	parentClassName: string;
};

/** Labels nested by the "/" in their names. Closed parents show the unread of everything under them. */
export function FolderTree<T extends { id: string; name: string }>(props: Props<T>) {
	const { storageKey, nodes, activeId } = props;
	// The user's own choice wins; otherwise only the way to the open label is expanded.
	const [choice, setChoice] = useState<Record<string, boolean>>(() => readStorage(storageKey, {}));
	const isOpen = (node: FolderTreeNode<T>) => choice[node.id] ?? (!!activeId && node.children.some((child) => folderTreeHas(child, activeId)));

	function toggle(node: FolderTreeNode<T>) {
		// Several trees can share the key, so start from what is stored now.
		const next = { ...readStorage<Record<string, boolean>>(storageKey, {}), [node.id]: !isOpen(node) };
		writeStorage(storageKey, next);
		setChoice(next);
	}

	return <>{nodes.map((node) => <Branch key={node.id} {...props} node={node} isOpen={isOpen} toggle={toggle} />)}</>;
}

function Branch<T extends { id: string; name: string }>({ node, isOpen, toggle, ...props }: Omit<Props<T>, "nodes"> & {
	node: FolderTreeNode<T>;
	isOpen: (node: FolderTreeNode<T>) => boolean;
	toggle: (node: FolderTreeNode<T>) => void;
}) {
	const nested = node.children.length > 0;
	const open = nested && isOpen(node);
	const count = open ? (node.folder ? props.counts[node.folder.id]?.unread ?? 0 : 0) : folderTreeUnread(node, props.counts);
	const Chevron = open ? ChevronDown : ChevronRight;
	return (
		<div>
			<div className="relative" title={node.path}>
				{node.folder ? props.renderFolder(node.folder, node.name, count) : (
					<button
						type="button"
						aria-expanded={open}
						onClick={() => toggle(node)}
						className={`flex h-8 w-full items-center rounded-r-full pr-3 text-left text-fg hover:bg-surface-strong max-md:min-h-11 ${props.parentClassName}`}
					>
						<Tag className="h-4 w-4 shrink-0 text-fg-muted" />
						<span className="min-w-0 flex-1 truncate">{node.name}</span>
						{count > 0 && <span className="text-xs text-fg-muted">{count > 99 ? "99+" : count}</span>}
					</button>
				)}
				{nested && (
					<button
						type="button"
						aria-expanded={open}
						aria-label={node.path}
						tabIndex={node.folder ? undefined : -1}
						onClick={() => toggle(node)}
						className="absolute top-0 left-0 flex h-8 w-6 items-center justify-center text-fg-muted hover:text-fg max-md:h-11"
					>
						<Chevron className="h-3 w-3" />
					</button>
				)}
			</div>
			{open && (
				<div style={{ paddingLeft: INDENT_PX }}>
					{node.children.map((child) => <Branch key={child.id} {...props} node={child} isOpen={isOpen} toggle={toggle} />)}
				</div>
			)}
		</div>
	);
}
