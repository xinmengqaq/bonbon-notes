import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, ReactNode } from "react";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  animateRowsEnter,
  animateRowsToPositions,
  captureRowPositions,
  spinOnce,
  staggerRows,
} from "../../ui-kit/index.ts";
import type { MenuItem, MenuPoint, RowPositions } from "../../ui-kit/index.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import { FolderRow } from "./FolderRow.tsx";
import { NoteRow } from "./NoteRow.tsx";
import {
  LIBRARY_DRAG_MIME,
  autoScrollVelocity,
  cancelDragSession,
  claimDragDrop,
  createDragAutoScroller,
  createDragHoverExpander,
  createDragSession,
  dragDropReason,
  dragStartPlan,
  dropDestinationOf,
} from "./drag.ts";
import type { DragAutoScroller, DragHoverExpander, DragSession } from "./drag.ts";
import type { FolderRenameView } from "./folderRename.ts";
import { LIBRARY_MENU_ITEMS, libraryMenuFor } from "./menu.ts";
import type { LibraryMenu, LibraryMenuActionId, LibraryMenuTarget } from "./menu.ts";
import {
  collapseHidesFocus,
  folderSelectionItem,
  noteSelectionItem,
  restoreHiddenRowFocus,
  sameSelectionItem,
  selectionItemsFromTreeRows,
  selectionKey,
} from "./selection.ts";
import type { SelectionItem, SelectionModifiers, SelectionStore } from "./selection.ts";
import type { LibraryReveal, LibraryView, NoteRow as NoteRowData } from "./store.ts";
import type { TransferOp } from "./transfer.ts";
import { buildTree, collectFolderPaths, folderLabelOf, treeIndentOf } from "./tree.ts";
import "./library.css";

/** 无结果空态的恢复动作；由根层按搜索/标签状态选好文案与回调，目录不判断业务。 */
export interface LibraryEmptyAction {
  label: string;
  onClick: () => void;
}

/** Shift+F10 打开焦点行菜单的注册口；由根层快捷键持有 ref，目录负责按当前对象开菜单。 */
export interface LibraryMenuOpenerRef {
  current: ((item: SelectionItem) => void) | null;
}

export interface LibraryProps {
  /** 整库的载入状态；决定骨架、空库和失败。 */
  view: LibraryView;
  /** 整库行（稳定顺序）；目录树与新增行识别都从这里取，不受筛选影响。 */
  allRows: readonly NoteRowData[];
  /** 经搜索和标签筛过的行；筛选模式下平铺显示。 */
  rows: NoteRowData[];
  /** 可信目录枚举的文件夹（含空文件夹）；与笔记路径派生的目录合并进同一棵树。 */
  folders: readonly string[];
  /** 没有搜索词也没有选中标签时为 true：显示目录树；否则显示筛选结果与所属目录提示。 */
  tree: boolean;
  /** 会话内折叠的文件夹路径。 */
  collapsed: ReadonlySet<string>;
  /** 最近一次定位请求；seq 递增时滚动到对应笔记行。 */
  reveal: LibraryReveal | null;
  /** 侧栏当前是否可见；被章节目录遮住时不消费定位请求。 */
  visible?: boolean;
  /** 目录选择的会话状态：选中集合、键盘焦点、锚点分开保存。 */
  selection: SelectionStore;
  /** 正在行内重命名的文件夹与输入状态；由根层持有并编排提交。 */
  renaming?: FolderRenameView | null;
  /** Shift+F10 等根层快捷键打开焦点行菜单的注册口。 */
  menuOpener?: LibraryMenuOpenerRef;
  /** 搜索框，由 search 模块画。 */
  search: ReactNode;
  /** 标签气泡，由 tag-filter 模块画。 */
  tags: ReactNode;
  /** 当前页签对应的目标身份键；同 id 两份文件按路径区分选中态。 */
  activeKey: string | null;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  onOpen: (target: NoteTarget) => void;
  /** 新建一篇（位置由根层按当前选择推导）；目录还在载入或载入失败时不可用。 */
  onCreate: () => void;
  /** 新建文件夹（位置由根层按当前选择推导）；与新建笔记共用工具栏「＋」下拉。 */
  onCreateFolder: () => void;
  /** 手动按最近更新重新排序；不自动随保存重排。 */
  onRefreshOrder: () => void;
  onToggleFolder: (path: string) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  /** 无结果时由根层组合好的唯一恢复按钮；没有筛选时不传。 */
  emptyRecovery?: LibraryEmptyAction;
  /** 菜单动作：回传动作 id 与打开菜单时的对象快照，确认与弹窗归 app。 */
  onMenuAction: (actionId: LibraryMenuActionId, context: LibraryMenuTarget) => void;
  /** 批量删除/移动/复制/粘贴进行中：目录置忙碌，阻止重复触发与打开菜单。 */
  busy?: boolean;
  /** 会话剪贴板是否有可粘贴对象；只影响菜单粘贴项可用状态。 */
  canPaste?: boolean;
  /** 顶层剪切对象的身份键（selectionKey）；对应的文件夹/笔记行显示待移动状态。 */
  cutKeys?: ReadonlySet<string>;
  /** 拖拽投放到文件夹或根目录：由根层复用预检→确认→逐篇保存→一次提交链路。 */
  onDropTransfer?: (op: TransferOp, dest: string, items: readonly SelectionItem[]) => void;
  onRetry: () => void;
}

interface MenuSession {
  open: boolean;
  context: LibraryMenuTarget;
  /** 菜单关闭后焦点回到哪一行；空白区域菜单为 null。 */
  focusItem: SelectionItem | null;
  point: MenuPoint;
}

interface DragHover {
  dest: string;
  op: TransferOp;
}

const NO_CUT_KEYS: ReadonlySet<string> = new Set();

function targetOf(row: NoteRowData): NoteTarget {
  return { id: row.id, path: row.path, baseMtime: row.mtime };
}

/** reveal 等入口会换一个新的折叠 Set；内容没变时不能误触发折叠 FLIP。 */
function samePathSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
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
function rowElementOf(container: ParentNode, item: SelectionItem): HTMLElement | null {
  if (item.kind === "folder") {
    return container.querySelector<HTMLElement>(
      `.folder-row[data-folder-path="${CSS.escape(item.path)}"] .folder-row__button`,
    );
  }
  return container.querySelector<HTMLElement>(
    `.note-row[data-note-key="${CSS.escape(item.path)}"] .note`,
  );
}

/** 目录：按文件夹树或筛选结果列出笔记，点一行打开页签；筛选与动作分发都是 app 组合出来的。 */
export function Library({
  view,
  allRows,
  rows,
  folders,
  tree,
  collapsed,
  reveal,
  visible = true,
  selection,
  renaming = null,
  menuOpener,
  search,
  tags,
  activeKey,
  coverUrl,
  onOpen,
  onCreate,
  onCreateFolder,
  onRefreshOrder,
  onToggleFolder,
  onCollapseAll,
  onExpandAll,
  emptyRecovery,
  onMenuAction,
  busy = false,
  canPaste = false,
  cutKeys = NO_CUT_KEYS,
  onDropTransfer,
  onRetry,
}: LibraryProps) {
  const body = useRef<HTMLDivElement>(null);
  const sortIcon = useRef<HTMLSpanElement>(null);
  const knownNotes = useRef(new Set<string>());
  const knownFolders = useRef(new Set<string>());
  const readyEntered = useRef(false);
  const pendingLayout = useRef<RowPositions | null>(null);
  const lastLayout = useRef<RowPositions | null>(null);
  const previousCollapsed = useRef(collapsed);
  const restoreFocusOnCollapse = useRef(false);
  const lastRevealSeq = useRef(0);
  const [menu, setMenu] = useState<MenuSession | null>(null);
  const [dragHover, setDragHover] = useState<DragHover | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragSessionRef = useRef<DragSession | null>(null);
  const dragIdRef = useRef(0);
  const hoverExpanderRef = useRef<DragHoverExpander | null>(null);
  const scrollerRef = useRef<DragAutoScroller | null>(null);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;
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
  const menuOpen = menu?.open === true;
  const focusItem = selectionState.focus;
  const openMenuForItemRef = useRef<(item: SelectionItem) => void>(() => {});

  const disposeDrag = useCallback(() => {
    cancelDragSession(dragSessionRef.current);
    dragSessionRef.current = null;
    hoverExpanderRef.current?.dispose();
    hoverExpanderRef.current = null;
    scrollerRef.current?.stop();
    scrollerRef.current = null;
  }, []);
  const finishDrag = useCallback(() => {
    disposeDrag();
    setDragHover(null);
    setDragActive(false);
  }, [disposeDrag]);

  useLayoutEffect(() => {
    if (!ready) {
      readyEntered.current = false;
      knownNotes.current = new Set();
      knownFolders.current = new Set();
      pendingLayout.current = null;
      lastLayout.current = null;
      previousCollapsed.current = collapsed;
      lastRevealSeq.current = 0;
      return;
    }
    const wasReady = readyEntered.current;
    const currentPaths = allRows.map((row) => row.path);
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
    const collapsedChanged = wasReady && !samePathSet(previousCollapsed.current, collapsed);
    const before = pendingLayout.current;
    pendingLayout.current = null;
    if (body.current !== null) {
      if (before !== null) {
        animateRowsToPositions(body.current, before);
      } else if (collapsedChanged && lastLayout.current !== null) {
        // 键盘快捷方式或外部入口折叠/展开时，用上一帧位置补位，保持同一套 FLIP。
        animateRowsToPositions(body.current, lastLayout.current);
      }
      lastLayout.current = captureRowPositions(body.current);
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

  // 忙碌、换库、切到筛选或切走侧栏时取消进行中的拖拽，清理悬停展开与自动滚动。
  useEffect(() => {
    if (busy || !ready || !visible || !tree) {
      finishDrag();
    }
  }, [busy, ready, visible, tree, finishDrag]);

  useEffect(() => {
    finishDrag();
  }, [selection, finishDrag]);

  useEffect(
    () => () => {
      disposeDrag();
    },
    [disposeDrag],
  );

  // 拖拽中按 Esc 取消拖拽并清反馈（取消不是错误）；捕获阶段先拦下，避免触发目录 Esc 动作。
  useEffect(() => {
    if (!dragActive) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) {
        return;
      }
      event.stopImmediatePropagation();
      cancelDragSession(dragSessionRef.current);
      finishDrag();
    };
    const onDragEnd = (): void => {
      finishDrag();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("dragend", onDragEnd);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("dragend", onDragEnd);
    };
  }, [dragActive, finishDrag]);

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

  function handleNoteSelect(
    target: NoteTarget,
    modifiers: SelectionModifiers,
    detail: number,
  ): void {
    if (busy) {
      return;
    }
    const item = noteSelectionItem(target);
    selection.click(item, visibleItemsRef.current, modifiers);
    // Ctrl/Shift 只改选择；普通单击打开，双击第二次不重复打开。
    if (modifiers.ctrl !== true && modifiers.shift !== true && detail <= 1) {
      onOpen(target);
    }
  }

  function handleFolderSelect(path: string, modifiers: SelectionModifiers): void {
    if (busy) {
      return;
    }
    selection.click(folderSelectionItem(path), visibleItemsRef.current, modifiers);
  }

  function handleRowFocus(item: SelectionItem): void {
    clearFocusRing();
    selection.setFocus(item);
  }

  function clearFocusRing(): void {
    const container = body.current;
    if (container === null) {
      return;
    }
    for (const element of container.querySelectorAll<HTMLElement>("[data-focus-ring]")) {
      element.removeAttribute("data-focus-ring");
    }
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

  /** 拖拽投放命中的目录：文件夹自身、笔记所在目录或列表末尾根目录投放区。 */
  function dropDestFromTarget(target: EventTarget | null): string | null {
    if (!(target instanceof Element)) {
      return null;
    }
    const row = target.closest<HTMLElement>(".folder-row, .note-row, .library__root-drop");
    if (row === null) {
      return null;
    }
    if (row.classList.contains("library__root-drop")) {
      return "";
    }
    if (row.classList.contains("folder-row")) {
      const path = row.dataset.folderPath;
      return path === undefined ? null : dropDestinationOf("folder", path);
    }
    const path = row.dataset.noteKey;
    return path === undefined ? null : dropDestinationOf("note", path);
  }

  function handleBodyDragStart(event: ReactDragEvent<HTMLDivElement>): void {
    if (!ready || busy || !tree || event.dataTransfer === null) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    // 箭头、更多按钮、输入框与封面图片都不作为拖拽起点；只从行主按钮开始。
    if (
      target.closest(
        "img, input, textarea, select, [contenteditable='true'], [contenteditable=''], .folder-row__toggle, .note-row__more",
      ) !== null
    ) {
      return;
    }
    const primary = target.closest<HTMLElement>(".folder-row__button, .note");
    if (primary === null) {
      return;
    }
    let item: SelectionItem | null = null;
    const folderRow = primary.closest<HTMLElement>(".folder-row");
    if (folderRow !== null) {
      const path = folderRow.dataset.folderPath;
      if (path !== undefined) {
        item = folderSelectionItem(path);
      }
    } else {
      const noteRow = primary.closest<HTMLElement>(".note-row");
      const path = noteRow?.dataset.noteKey;
      if (path !== undefined) {
        const row = allRows.find((entry) => entry.path === path);
        if (row !== undefined) {
          item = noteSelectionItem(row);
        }
      }
    }
    if (item === null) {
      return;
    }
    if (dragSessionRef.current !== null) {
      disposeDrag();
    }
    const plan = dragStartPlan(selection.get(), item);
    if (plan.items.length === 0) {
      return;
    }
    if (plan.selectRow) {
      selection.click(item, visibleItemsRef.current);
    }
    dragIdRef.current += 1;
    dragSessionRef.current = createDragSession(dragIdRef.current, plan.items);
    event.dataTransfer.effectAllowed = "copyMove";
    try {
      event.dataTransfer.setData(LIBRARY_DRAG_MIME, JSON.stringify(plan.items));
    } catch {
      // 某些环境限制自定义类型写入；拖拽仍按内存会话继续，不阻断。
    }
    hoverExpanderRef.current?.dispose();
    hoverExpanderRef.current = createDragHoverExpander((path) => {
      if (collapsedRef.current.has(path)) {
        captureLayout();
        onToggleFolder(path);
      }
    });
    scrollerRef.current?.stop();
    scrollerRef.current = createDragAutoScroller((dy) => {
      const container = body.current;
      if (container !== null) {
        container.scrollTop += dy;
      }
    });
    setDragHover(null);
    setDragActive(true);
  }

  function handleBodyDragOver(event: ReactDragEvent<HTMLDivElement>): void {
    const session = dragSessionRef.current;
    if (session === null || session.submitted || session.cancelled) {
      return;
    }
    const container = body.current;
    if (container !== null) {
      const rect = container.getBoundingClientRect();
      const scrollable = container.scrollHeight > container.clientHeight + 1;
      scrollerRef.current?.setVelocity(
        scrollable ? autoScrollVelocity(event.clientY, rect.top, rect.bottom) : 0,
      );
    }
    const dest = dropDestFromTarget(event.target);
    const op: TransferOp = event.ctrlKey ? "copy" : "move";
    if (dest === null || dragDropReason(session.items, dest, op) !== null) {
      hoverExpanderRef.current?.cancel();
      setDragHover(null);
      // 禁止目标也要拦住默认行为，否则经过同目录/自身行后浏览器不再派发后续 dragover/drop。
      event.preventDefault();
      if (event.dataTransfer !== null) {
        event.dataTransfer.dropEffect = "none";
      }
      return;
    }
    event.preventDefault();
    if (event.dataTransfer !== null) {
      event.dataTransfer.dropEffect = op === "copy" ? "copy" : "move";
    }
    if (collapsedRef.current.has(dest)) {
      hoverExpanderRef.current?.hover(dest);
    } else {
      hoverExpanderRef.current?.cancel();
    }
    setDragHover((current) =>
      current !== null && current.dest === dest && current.op === op
        ? current
        : { dest, op },
    );
  }

  function handleBodyDragLeave(event: ReactDragEvent<HTMLDivElement>): void {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) {
      return;
    }
    hoverExpanderRef.current?.cancel();
    scrollerRef.current?.stop();
    setDragHover(null);
  }

  function handleBodyDrop(event: ReactDragEvent<HTMLDivElement>): void {
    const session = dragSessionRef.current;
    if (session === null) {
      return;
    }
    const dest = dropDestFromTarget(event.target);
    const op: TransferOp = event.ctrlKey ? "copy" : "move";
    if (dest === null || dragDropReason(session.items, dest, op) !== null) {
      event.preventDefault();
      finishDrag();
      return;
    }
    event.preventDefault();
    const claimed = claimDragDrop(session);
    const items = claimed === null ? null : [...claimed.items];
    finishDrag();
    if (items !== null) {
      onDropTransfer?.(op, dest, items);
    }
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

  return (
    <section className="library" aria-label="目录" aria-busy={busy ? true : undefined}>
      <header className="library__head">
        <h1 className="library__title">
          糖纸
          <span className="library__en">sugar wrap</span>
        </h1>
        <div className="library__actions">
          <IconButton
            className="library__sort"
            label="刷新排序"
            disabled={view.status !== "ready" || busy}
            onClick={refreshOrder}
          >
            <span className="library__sort-icon" ref={sortIcon} aria-hidden="true">
              <Icon name="refresh" size={15} strokeWidth={1.9} />
            </span>
          </IconButton>
          <IconButton
            className="library__fold"
            label={allCollapsed ? "全部展开" : "全部折叠"}
            disabled={view.status !== "ready" || !tree || folderPaths.length === 0 || busy}
            onClick={toggleAllFolders}
          >
            <Icon name={allCollapsed ? "expand" : "collapse"} size={15} strokeWidth={1.9} />
          </IconButton>
          <Menu
            className="library__new"
            label="新建"
            triggerContent={<Icon name="plus" size={15} strokeWidth={2} />}
            disabled={view.status !== "ready" || busy}
            items={[
              {
                ...LIBRARY_MENU_ITEMS.newNote,
                disabled: view.status !== "ready" || busy,
                onSelect: onCreate,
              },
              {
                ...LIBRARY_MENU_ITEMS.newFolder,
                disabled: view.status !== "ready" || busy,
                onSelect: onCreateFolder,
              },
            ]}
          />
        </div>
      </header>

      {search}
      {tags}

      {/* 空白点击后焦点落在这里，方向键从一个都没有焦点行开始；行内用 roving tabindex。 */}
      <div
        className="library__body"
        ref={body}
        tabIndex={-1}
        aria-busy={busy ? true : undefined}
        data-busy={busy ? "true" : undefined}
        onClick={handleBodyClick}
        onContextMenu={handleBodyContextMenu}
        onPointerDownCapture={() => clearFocusRing()}
        onDragStart={handleBodyDragStart}
        onDragOver={handleBodyDragOver}
        onDragLeave={handleBodyDragLeave}
        onDrop={handleBodyDrop}
        onDragEnd={() => finishDrag()}
      >
        {view.status === "loading" ? <Loading /> : null}

        {view.status === "failed" ? (
          <EmptyState
            icon="warning"
            title="没法读取笔记"
            hint={view.message}
            action={<Button onClick={onRetry}>重试</Button>}
          />
        ) : null}

        {view.status === "ready" &&
        view.rows.length === 0 &&
        !(tree && folders.length > 0) ? (
          <EmptyState
            icon="note"
            title="还没有笔记"
            hint="放进这个文件夹的 .md 会出现在这里。"
            action={
              <Button variant="primary" onClick={onCreate}>
                写一页
              </Button>
            }
          />
        ) : null}

        {view.status === "ready" && view.rows.length > 0 && rows.length === 0 ? (
          <EmptyState
            icon="cloud"
            title="没有找到"
            action={
              emptyRecovery === undefined ? undefined : (
                <Button variant="primary" onClick={emptyRecovery.onClick}>
                  {emptyRecovery.label}
                </Button>
              )
            }
          />
        ) : null}

        {view.status === "ready" && (tree ? treeRows.length > 0 : rows.length > 0) ? (
          <div className="library__rows">
            {tree
              ? treeRows.map((item) => {
                  if (item.kind === "folder") {
                    const selectionItem = folderSelectionItem(item.path);
                    const key = selectionKey(selectionItem);
                    return (
                      <FolderRow
                        key={`folder:${item.path}`}
                        path={item.path}
                        name={item.name}
                        expanded={item.expanded}
                        indent={treeIndentOf(item.depth)}
                        selected={selectedKeys.has(key)}
                        tabStop={key === tabStopKey}
                        cut={cutKeys.has(key)}
                        draggable={ready && !busy}
                        dropEffect={
                          dragHover !== null && dragHover.dest === item.path
                            ? dragHover.op
                            : null
                        }
                        renaming={renaming !== null && renaming.path === item.path ? renaming : null}
                        onSelect={handleFolderSelect}
                        onToggle={toggleFolder}
                        onFocus={(path) => handleRowFocus(folderSelectionItem(path))}
                        onContextMenu={openFolderContext}
                      />
                    );
                  }
                  const selectionItem = noteSelectionItem(item.row);
                  const key = selectionKey(selectionItem);
                  return (
                    <NoteRow
                      key={item.row.path}
                      row={item.row}
                      active={noteKey(item.row) === activeKey}
                      indent={treeIndentOf(item.depth)}
                      selected={selectedKeys.has(key)}
                      tabStop={key === tabStopKey}
                      cut={cutKeys.has(key)}
                      draggable={ready && !busy}
                      coverUrl={coverUrl}
                      onSelect={handleNoteSelect}
                      onFocus={(target) => handleRowFocus(noteSelectionItem(target))}
                      menuItems={noteMenuItems(item.row)}
                      onContextMenu={openNoteContext}
                    />
                  );
                })
              : rows.map((row) => {
                  const selectionItem = noteSelectionItem(row);
                  const key = selectionKey(selectionItem);
                  return (
                    <NoteRow
                      key={row.path}
                      row={row}
                      active={noteKey(row) === activeKey}
                      indent={0}
                      folderHint={folderLabelOf(row.path)}
                      selected={selectedKeys.has(key)}
                      tabStop={key === tabStopKey}
                      cut={cutKeys.has(key)}
                      coverUrl={coverUrl}
                      onSelect={handleNoteSelect}
                      onFocus={(target) => handleRowFocus(noteSelectionItem(target))}
                      menuItems={noteMenuItems(row)}
                      onContextMenu={openNoteContext}
                    />
                  );
                })}
          </div>
        ) : null}

        {view.status === "ready" && tree && treeRows.length > 0 ? (
          <div
            className="library__root-drop"
            aria-hidden="true"
            data-drop={dragHover !== null && dragHover.dest === "" ? dragHover.op : undefined}
          />
        ) : null}
      </div>

      {menu === null ? null : (
        <Menu
          label={contextLabel}
          items={contextItems}
          open={menu.open}
          onOpenChange={closeMenu}
          point={menu.point}
          onClosed={restoreFocusAfterMenu}
        />
      )}
    </section>
  );
}

function Loading() {
  return (
    <div className="library__skeleton" aria-busy="true" aria-label="正在载入笔记">
      {Array.from({ length: 10 }, (_, index) => (
        <div className="skeleton" key={index} aria-hidden="true">
          <span className="skeleton__cover" />
          <span className="skeleton__line skeleton__line--title" />
          <span className="skeleton__line skeleton__line--meta" />
        </div>
      ))}
    </div>
  );
}
