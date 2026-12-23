import { useEffect, useRef } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import type { MenuItem, MenuPoint } from "../../ui-kit/index.ts";
import type { NoteTarget } from "../../shared/types.ts";
import { libraryMenuFor } from "./menu.ts";
import type { LibraryMenu, LibraryMenuActionId, LibraryMenuTarget } from "./menu.ts";
import { folderSelectionItem, noteSelectionItem, sameSelectionItem } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";
import type { NoteRow as NoteRowData } from "./store.ts";
import type { LibraryProps } from "./Library.tsx";
import type { LibraryRows } from "./useLibraryRows.ts";
import type { Dispatch, SetStateAction } from "react";
import { rowElementOf } from "./useLibraryRows.ts";
import type { LibraryLayout } from "./useLibraryLayout.ts";

export interface MenuSession {
  open: boolean;
  context: LibraryMenuTarget;
  /** 菜单关闭后焦点回到哪一行；空白区域菜单为 null。 */
  focusItem: SelectionItem | null;
  point: MenuPoint;
}

function targetOf(row: NoteRowData): NoteTarget {
  return { id: row.id, path: row.path, baseMtime: row.mtime };
}

export function useLibraryMenu(
  props: LibraryProps,
  rows: LibraryRows,
  layout: LibraryLayout,
  menu: MenuSession | null,
  setMenu: Dispatch<SetStateAction<MenuSession | null>>,
) {
  const {
    visible = true, menuOpener, busy = false, selection, onMenuAction, canPaste = false, tree, allRows,
  } = props;
  const { ready, visibleItemsRef, body, allCollapsed, folderPaths, visibleItems } = rows;
  const { toggleAllFolders, refreshOrder } = layout;
  const openMenuForItemRef = useRef<(item: SelectionItem) => void>(() => {});

  // 换库、载入失败或目录被遮住时收起仍打开的右键菜单，避免菜单对着已不存在的行。
  useEffect(() => {
    if (ready && visible) {
      return;
    }
    setMenu((current) =>
      current === null || !current.open ? current : { ...current, open: false },
    );
  }, [ready, visible]);

  useEffect(() => {
    if (menuOpener === undefined) {
      return;
    }
    const opener = (item: SelectionItem) => openMenuForItemRef.current(item);
    menuOpener.current = opener;
    return () => {
      if (menuOpener.current === opener) {
        menuOpener.current = null;
      }
    };
  }, [menuOpener]);

  function runMenuAction(actionId: LibraryMenuActionId, context: LibraryMenuTarget): void {
    if (busy || !ready) {
      return;
    }
    if (context.kind === "blank" && actionId === "select-all") {
      if (visibleItemsRef.current.length > 0) {
        selection.selectAll(visibleItemsRef.current);
      }
      return;
    }
    if (context.kind === "blank" && context.filtered !== true) {
      if (actionId === "toggle-folders") {
        toggleAllFolders();
        return;
      }
      if (actionId === "refresh-order") {
        refreshOrder();
        return;
      }
    }
    onMenuAction(actionId, context);
  }

  function menuItemsFor(model: LibraryMenu, context: LibraryMenuTarget): MenuItem[] {
    const items: MenuItem[] = [];
    model.groups.forEach((group, groupIndex) => {
      group.items.forEach((item, itemIndex) => {
        items.push({
          id: item.id,
          label: item.label,
          icon: item.icon,
          ...(item.shortcut === undefined ? {} : { shortcut: item.shortcut }),
          ...(busy || item.disabled === true ? { disabled: true } : {}),
          groupStart: groupIndex > 0 && itemIndex === 0,
          onSelect: () => {
            if (!busy && item.disabled !== true) {
              runMenuAction(item.id, context);
            }
          },
        });
      });
    });
    return items;
  }

  function noteMenuItems(row: NoteRowData): MenuItem[] {
    const context: LibraryMenuTarget = { kind: "note", target: targetOf(row) };
    return menuItemsFor(libraryMenuFor(context, { canPaste }), context);
  }

  function openItemMenu(
    item: SelectionItem,
    singleContext: LibraryMenuTarget,
    x: number,
    y: number,
  ): void {
    if (busy) {
      return;
    }
    const state = selection.get();
    const alreadySelected = state.selected.some((selected) => sameSelectionItem(selected, item));
    if (alreadySelected && state.selected.length > 1) {
      selection.selectForMenu(item);
      setMenu({
        open: true,
        context: { kind: "multi", items: [...selection.get().selected] },
        focusItem: item,
        point: { x, y },
      });
      return;
    }
    selection.selectForMenu(item);
    setMenu({ open: true, context: singleContext, focusItem: item, point: { x, y } });
  }

  function openNoteContext(target: NoteTarget, x: number, y: number): void {
    openItemMenu(noteSelectionItem(target), { kind: "note", target }, x, y);
  }

  function openFolderContext(path: string, x: number, y: number): void {
    openItemMenu(folderSelectionItem(path), { kind: "folder", path }, x, y);
  }

  function openBlankContext(x: number, y: number): void {
    if (busy) {
      return;
    }
    selection.clear();
    setMenu({
      open: true,
      context: { kind: "blank", filtered: !tree },
      focusItem: null,
      point: { x, y },
    });
  }

  openMenuForItemRef.current = (item: SelectionItem): void => {
    if (!ready || busy) {
      return;
    }
    const container = body.current;
    let x = 12;
    let y = 12;
    if (container !== null) {
      const rowElement = rowElementOf(container, item);
      const row = rowElement?.closest<HTMLElement>(".folder-row, .note-row") ?? null;
      if (row !== null) {
        const rect = row.getBoundingClientRect();
        x = Math.round(rect.left + 24);
        y = Math.round(rect.top + rect.height / 2);
      }
    }
    if (item.kind === "folder") {
      openItemMenu(item, { kind: "folder", path: item.path }, x, y);
      return;
    }
    const rowData = allRows.find((row) => row.path === item.path && row.id === item.id);
    if (rowData === undefined) {
      return;
    }
    openItemMenu(item, { kind: "note", target: targetOf(rowData) }, x, y);
  };

  function handleBodyContextMenu(event: ReactMouseEvent<HTMLDivElement>): void {
    if (event.target instanceof Element && event.target.closest(".folder-row, .note-row") !== null) {
      return;
    }
    // 目录区域内不弹 WebView 英文菜单；载入中、忙碌或失败时没有可执行的对象菜单，只吞掉默认菜单。
    event.preventDefault();
    if (!ready || busy) {
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    const x = Math.round(event.clientX === 0 ? rect.left + 16 : event.clientX);
    const y = Math.round(event.clientY === 0 ? rect.top + 16 : event.clientY);
    openBlankContext(x, y);
  }

  function handleBodyClick(event: ReactMouseEvent<HTMLDivElement>): void {
    if (busy) {
      return;
    }
    if (event.target instanceof Element) {
      if (event.target.closest(".folder-row, .note-row") !== null) {
        return;
      }
      if (event.target.closest("button, a, input, textarea, select") !== null) {
        return;
      }
    }
    selection.clear();
    body.current?.focus({ preventScroll: true });
  }


  function closeMenu(next: boolean): void {
    setMenu((current) => (current === null ? null : { ...current, open: next }));
  }

  /** 菜单关闭后把焦点还给被右键/快捷键指向的行；行已不在（删除、折叠、筛选变化）就回到目录本身。 */
  function restoreFocusAfterMenu(): void {
    const item = menu?.focusItem ?? null;
    if (item !== null && body.current !== null) {
      const target = rowElementOf(body.current, item);
      if (target !== null) {
        target.focus({ preventScroll: true });
        return;
      }
    }
    body.current?.focus({ preventScroll: true });
  }

  const contextModel =
    menu === null
      ? null
      : libraryMenuFor(menu.context, {
          canPaste,
          allCollapsed,
          hasFolders: folderPaths.length > 0,
          canSelectAll: visibleItems.length > 0,
        });
  const contextItems =
    menu === null || contextModel === null ? [] : menuItemsFor(contextModel, menu.context);
  const contextLabel =
    menu?.context.kind === "note"
      ? "笔记菜单"
      : menu?.context.kind === "folder"
        ? "文件夹菜单"
        : menu?.context.kind === "multi"
          ? "多选菜单"
          : "目录菜单";

  return {
    handleBodyClick, handleBodyContextMenu, openFolderContext, noteMenuItems, openNoteContext,
    contextLabel, contextItems, closeMenu, restoreFocusAfterMenu,
  };
}
