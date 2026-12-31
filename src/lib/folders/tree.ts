/** Labels are flat in the database; a "/" in the name (as Gmail writes nested labels) places one under another. */
export type FolderTreeNode<T> = {
	/** The folder's id, or the path of a parent that is not a label itself. */
	id: string;
	name: string;
	path: string;
	folder?: T;
	children: FolderTreeNode<T>[];
};

export function buildFolderTree<T extends { id: string; name: string }>(folders: T[]): FolderTreeNode<T>[] {
	const roots: FolderTreeNode<T>[] = [];
	const byPath = new Map<string, FolderTreeNode<T>>();
	const nodeAt = (parts: string[]): FolderTreeNode<T> => {
		const path = parts.join("/");
		const existing = byPath.get(path);
		if (existing) return existing;
		const node: FolderTreeNode<T> = { id: `path:${path}`, name: parts[parts.length - 1], path, children: [] };
		byPath.set(path, node);
		(parts.length > 1 ? nodeAt(parts.slice(0, -1)).children : roots).push(node);
		return node;
	};
	for (const folder of folders) {
		const parts = folder.name.split("/").map((part) => part.trim());
		const node = nodeAt(parts.every(Boolean) ? parts : [folder.name]);
		if (node.folder) {
			roots.push({ id: folder.id, name: folder.name, path: folder.name, folder, children: [] });
			continue;
		}
		node.id = folder.id;
		node.folder = folder;
	}
	const sort = (nodes: FolderTreeNode<T>[]) => {
		nodes.sort((a, b) => a.name.localeCompare(b.name));
		for (const node of nodes) sort(node.children);
	};
	sort(roots);
	return roots;
}

/** Unread of a label and everything under it, for a parent shown closed. */
export function folderTreeUnread<T extends { id: string }>(node: FolderTreeNode<T>, counts: Record<string, { unread: number } | undefined>): number {
	return node.children.reduce((total, child) => total + folderTreeUnread(child, counts), node.folder ? counts[node.folder.id]?.unread ?? 0 : 0);
}

export function folderTreeHas<T extends { id: string }>(node: FolderTreeNode<T>, folderId: string): boolean {
	return node.folder?.id === folderId || node.children.some((child) => folderTreeHas(child, folderId));
}
