import { useLayoutEffect, useRef } from "react";
import {
  animateRowsEnter, animateRowsToPositions, captureRowPositions, spinOnce, staggerRows,
} from "../../ui-kit/index.ts";
import type { RowPositions } from "../../ui-kit/index.ts";
import { collapseHidesFocus, restoreHiddenRowFocus } from "./selection.ts";
import { collectFolderPaths } from "./tree.ts";
import type { LibraryProps } from "./Library.tsx";
import type { LibraryRows } from "./useLibraryRows.ts";
import { samePathSet, rowElementOf } from "./useLibraryRows.ts";

export function useLibraryLayout(props: LibraryProps, rows: LibraryRows, menuOpen: boolean) {
  const {
    collapsed, allRows, folders, selection, reveal, visible = true, tree, busy = false,
    onRefreshOrder, onToggleFolder, onExpandAll, onCollapseAll,
  } = props;
  const { body, sortIcon, ready, allCollapsed, visibleItemsRef, visibleSignature, focusItem } = rows;
  const knownNotes = useRef(new Set<string>());
  const knownFolders = useRef(new Set<string>());
  const readyEntered = useRef(false);
  const pendingLayout = useRef<RowPositions | null>(null);
  const lastLayout = useRef<RowPositions | null>(null);
  const previousCollapsed = useRef(collapsed);
  const restoreFocusOnCollapse = useRef(false);
  const lastRevealSeq = useRef(0);
  /** 上一次真正做过布局测量的行集合顺序与目录列表；内容变了但两者没变就不用量位置。 */
  const lastLayoutKey = useRef<string | null>(null);
  const lastFoldersKey = useRef<string | null>(null);

  useLayoutEffect(() => {
    if (!ready) {
      readyEntered.current = false;
      knownNotes.current = new Set();
      knownFolders.current = new Set();
      pendingLayout.current = null;
      lastLayout.current = null;
      previousCollapsed.current = collapsed;
      lastRevealSeq.current = 0;
      lastLayoutKey.current = null;
      lastFoldersKey.current = null;
      return;
    }
    const wasReady = readyEntered.current;
    const collapsedChanged = wasReady && !samePathSet(previousCollapsed.current, collapsed);
    const currentPaths = allRows.map((row) => row.path);
    const layoutKey = currentPaths.join("\n");
    const foldersKey = folders.join("\n");
    if (
      wasReady &&
      layoutKey === lastLayoutKey.current &&
      foldersKey === lastFoldersKey.current &&
      !collapsedChanged &&
      pendingLayout.current === null
    ) {
      // 行的集合、顺序、目录与折叠状态都没变（例如只更新了正文摘要或标题）：行位置不变，跳过全量测位与入场 diff。
      previousCollapsed.current = collapsed;
      return;
    }
    lastLayoutKey.current = layoutKey;
    lastFoldersKey.current = foldersKey;
    const before = pendingLayout.current;
    pendingLayout.current = null;
    if (body.current !== null) {
      // 先清掉进行中的位移并记下这一帧的最终位置，再播动效；放到动效之后会把刚起步的 FLIP 打断在起始态，行停在旧位置。
      const settled = lastLayout.current;
      lastLayout.current = captureRowPositions(body.current);
      if (before !== null) {
        animateRowsToPositions(body.current, before);
      } else if (collapsedChanged && settled !== null) {
        // 键盘快捷方式或外部入口折叠/展开时，用上一帧位置补位，保持同一套 FLIP。
        animateRowsToPositions(body.current, settled);
      }
    }
    const currentNotes = new Set(currentPaths);
    const currentFolders = new Set(collectFolderPaths(currentPaths, folders));
    if (!readyEntered.current) {
      readyEntered.current = true;
      knownNotes.current = currentNotes;
      knownFolders.current = currentFolders;
      if (body.current !== null) {
        staggerRows(body.current);
      }
    } else {
      const freshNotes = new Set(
        [...currentNotes].filter((path) => !knownNotes.current.has(path)),
      );
      const freshFolders = new Set(
        [...currentFolders].filter((path) => !knownFolders.current.has(path)),
      );
      knownNotes.current = currentNotes;
      knownFolders.current = currentFolders;
      if (body.current !== null && (freshNotes.size > 0 || freshFolders.size > 0)) {
        const entering: HTMLElement[] = [];
        for (const element of body.current.querySelectorAll<HTMLElement>(".note-row")) {
          if (element.dataset.noteKey !== undefined && freshNotes.has(element.dataset.noteKey)) {
            entering.push(element);
          }
        }
        for (const element of body.current.querySelectorAll<HTMLElement>(".folder-row")) {
          if (
            element.dataset.folderPath !== undefined &&
            freshFolders.has(element.dataset.folderPath)
          ) {
            entering.push(element);
          }
        }
        animateRowsEnter(entering);
      }
    }
    previousCollapsed.current = collapsed;
  }, [ready, allRows, collapsed, folders]);

  useLayoutEffect(() => {
    if (!ready) {
      return;
    }
    // 折叠、外部删除、筛选结果变化后：被隐藏的选中项移出选区，隐藏的焦点回到最近可见祖先文件夹。
    const container = body.current;
    const beforeFocus = selection.get().focus;
    const restoreArmed = restoreFocusOnCollapse.current;
    restoreFocusOnCollapse.current = false;
    selection.pruneToVisible(visibleItemsRef.current);
    const afterFocus = selection.get().focus;
    // 折叠隐藏了焦点行时，DOM 焦点可能随被移除的行掉到 body；把它交回可见父文件夹并显示轮廓。
    const restored = restoreHiddenRowFocus(beforeFocus, afterFocus, restoreArmed, (item) =>
      container === null ? null : rowElementOf(container, item),
    );
    if (restored !== null) {
      restored.scrollIntoView({ block: "nearest" });
    }
  }, [ready, visibleSignature, selection]);

  useLayoutEffect(() => {
    if (!ready || menuOpen || focusItem === null) {
      return;
    }
    const container = body.current;
    if (container === null) {
      return;
    }
    const active = document.activeElement;
    const ownsFocus =
      active instanceof Element && (active === container || container.contains(active));
    if (!ownsFocus) {
      return;
    }
    const target = rowElementOf(container, focusItem);
    if (target === null) {
      return;
    }
    if (active !== target) {
      target.focus({ preventScroll: true });
    }
    target.scrollIntoView({ block: "nearest" });
  }, [ready, menuOpen, focusItem]);

  useLayoutEffect(() => {
    if (reveal === null) {
      lastRevealSeq.current = 0;
      return;
    }
    if (!visible || !ready || !tree || reveal.seq <= lastRevealSeq.current) {
      return;
    }
    const container = body.current;
    if (container === null) {
      return;
    }
    let target: HTMLElement | undefined;
    for (const element of container.querySelectorAll<HTMLElement>(".note-row")) {
      if (element.dataset.noteKey === reveal.path) {
        target = element;
        break;
      }
    }
    if (target === undefined) {
      for (const element of container.querySelectorAll<HTMLElement>(".folder-row")) {
        if (element.dataset.folderPath === reveal.path) {
          target = element;
          break;
        }
      }
    }
    if (target === undefined) {
      return;
    }
    lastRevealSeq.current = reveal.seq;
    target.scrollIntoView({ block: "nearest" });
  }, [visible, ready, tree, reveal, folders, allRows]);

  function captureLayout(): void {
    if (body.current !== null) {
      pendingLayout.current = captureRowPositions(body.current);
    }
  }

  function refreshOrder(): void {
    if (busy) {
      return;
    }
    captureLayout();
    if (sortIcon.current !== null) {
      spinOnce(sortIcon.current);
    }
    onRefreshOrder();
  }

  function toggleFolder(path: string): void {
    if (busy) {
      return;
    }
    const container = body.current;
    const active = document.activeElement;
    const ownsFocus =
      container !== null &&
      active instanceof Element &&
      (active === container || container.contains(active));
    const collapsing = !collapsed.has(path);
    restoreFocusOnCollapse.current =
      ownsFocus &&
      collapsing &&
      collapseHidesFocus(selection.get().focus, { kind: "folder", path });
    captureLayout();
    onToggleFolder(path);
  }

  function toggleAllFolders(): void {
    if (busy) {
      return;
    }
    restoreFocusOnCollapse.current =
      !allCollapsed &&
      collapseHidesFocus(selection.get().focus, { kind: "all" });
    captureLayout();
    if (allCollapsed) {
      onExpandAll();
    } else {
      onCollapseAll();
    }
  }

  return { captureLayout, toggleAllFolders, refreshOrder, toggleFolder };
}

export type LibraryLayout = ReturnType<typeof useLibraryLayout>;
