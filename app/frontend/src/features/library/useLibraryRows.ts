import { useRef, useSyncExternalStore } from "react";
import { noteSelectionItem, selectionItemsFromTreeRows, selectionKey } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";
import { buildTree, collectFolderPaths } from "./tree.ts";
import type { LibraryProps } from "./Library.tsx";

/** reveal 等入口会换一个新的折叠 Set；内容没变时不能误触发折叠 FLIP。 */
export function samePathSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a === b) {
    return true;
  }
  if (a.size !== b.size) {
    return false;
  }
  for (const path of a) {
    if (!b.has(path)) {
      return false;
    }
  }
  return true;
}

/** 找某一行可获得焦点的按钮：文件夹行主按钮或笔记行按钮。 */
export function rowElementOf(container: ParentNode, item: SelectionItem): HTMLElement | null {
  if (item.kind === "folder") {
    return container.querySelector<HTMLElement>(
      `.folder-row[data-folder-path="${CSS.escape(item.path)}"] .folder-row__button`,
    );
  }
  return container.querySelector<HTMLElement>(
    `.note-row[data-note-key="${CSS.escape(item.path)}"] .note`,
  );
}

export function useLibraryRows({ collapsed, selection, view, tree, allRows, folders, rows }: LibraryProps) {
  const body = useRef<HTMLDivElement>(null);
  const sortIcon = useRef<HTMLSpanElement>(null);
  const selectionState = useSyncExternalStore(selection.subscribe, selection.get, selection.get);
  const ready = view.status === "ready";
  const treeRows = tree ? buildTree(allRows, collapsed, folders) : [];
  const folderPaths = collectFolderPaths(
    allRows.map((row) => row.path),
    folders,
  );
  const allCollapsed =
    folderPaths.length > 0 && folderPaths.every((path) => collapsed.has(path));
  const visibleItems = tree
    ? selectionItemsFromTreeRows(treeRows)
    : rows.map((row) => noteSelectionItem(row));
  const visibleItemsRef = useRef(visibleItems);
  visibleItemsRef.current = visibleItems;
  const visibleSignature = visibleItems.map(selectionKey).join("\n");
  const selectedKeys = new Set(selectionState.selected.map(selectionKey));
  const focusedKey = selectionState.focus === null ? null : selectionKey(selectionState.focus);
  const hasFocusedVisible =
    focusedKey !== null && visibleItems.some((item) => selectionKey(item) === focusedKey);
  const tabStopKey = hasFocusedVisible
    ? focusedKey
    : visibleItems.length > 0
      ? selectionKey(visibleItems[0]!)
      : null;
  const focusItem = selectionState.focus;
  return {
    body, sortIcon, ready, treeRows, folderPaths, allCollapsed, visibleItems, visibleItemsRef,
    visibleSignature, selectedKeys, tabStopKey, focusItem,
  };
}

export type LibraryRows = ReturnType<typeof useLibraryRows>;
