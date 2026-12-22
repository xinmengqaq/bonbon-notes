/*
 * 目录选择的会话状态：选中集合、键盘焦点、选择锚点分开保存，互不混同。
 * 当前打开的笔记由 workspace 状态单独持有，这里不碰它。
 * 范围按调用方给的当前可见行顺序计算（树模式含文件夹行，筛选模式只有笔记行）。
 * 纯逻辑，不读 DOM、不写配置；换库随新会话清空。
 */
import type { NoteRef } from "../../shared/types.ts";
import { buildTree } from "./tree.ts";
import type { TreeRow } from "./tree.ts";

export type SelectionItem =
  | { kind: "note"; id: string; path: string }
  | { kind: "folder"; path: string };

export function noteSelectionItem(ref: Pick<NoteRef, "id" | "path">): SelectionItem {
  return { kind: "note", id: ref.id, path: ref.path };
}

export function folderSelectionItem(path: string): SelectionItem {
  return { kind: "folder", path };
}

/** 选中对象的身份键：笔记按路径 + id，文件夹按路径，互不混淆。 */
export function selectionKey(item: SelectionItem): string {
  return item.kind === "note" ? `note|${item.path}|${item.id}` : `folder|${item.path}`;
}

export function sameSelectionItem(a: SelectionItem, b: SelectionItem): boolean {
  return selectionKey(a) === selectionKey(b);
}

/** 异步检查/重新取数期间核对选择是否被改动：选中集合、焦点与锚点一起比较。 */
export function selectionSignature(state: SelectionState): string {
  const selected = state.selected.map(selectionKey).join("\n");
  const focus = state.focus === null ? "" : selectionKey(state.focus);
  const anchor = state.anchor === null ? "" : selectionKey(state.anchor);
  return `${selected}\u0001${focus}\u0001${anchor}`;
}

export interface SelectionModifiers {
  ctrl?: boolean;
  shift?: boolean;
}

export interface SelectionState {
  /** 用户准备操作的对象集合；父子同时选中原样保留，归并留给后续批量操作。 */
  readonly selected: readonly SelectionItem[];
  /** 键盘焦点所在的可见行；与选中集合相互独立。 */
  readonly focus: SelectionItem | null;
  /** Shift 连续选择的起点。 */
  readonly anchor: SelectionItem | null;
}

export interface SelectionStore {
  get(): SelectionState;
  subscribe(listener: () => void): () => void;

  /** 鼠标左键点击对象：单击单选，Ctrl 追加/取消，Shift 范围，Ctrl+Shift 追加范围。 */
  click(
    item: SelectionItem,
    visible: readonly SelectionItem[],
    modifiers?: SelectionModifiers,
  ): void;
  /** 右键一个对象：未选中时改为单选它；已选中时保留选择集合，焦点移到该项。 */
  selectForMenu(item: SelectionItem): void;
  /** 清空选中、焦点与锚点（单击/右键空白、搜索词或标签变化、换库）。 */
  clear(): void;
  /** Esc：清空选中与锚点，保留键盘焦点，方便继续用方向键。 */
  clearSelection(): void;
  /**
   * 折叠一个文件夹后调用：移除其后代子项的选中；焦点在后代子项上时回到该文件夹；
   * 不自动把父文件夹加入选择集合。
   */
  collapseFolder(folderPath: string): void;
  /** 可见行变化后裁剪：移除不可见的选中；焦点隐藏时落到最近的可见祖先文件夹。 */
  pruneToVisible(visible: readonly SelectionItem[]): void;
  /** 只改键盘焦点（行内获得焦点、Ctrl+↑/↓），不动选中与锚点。 */
  setFocus(item: SelectionItem | null): void;
  /** ↑/↓：替换选区；extend 为真时从锚点连续选择（Shift+↑/↓）。 */
  move(visible: readonly SelectionItem[], direction: -1 | 1, extend: boolean): void;
  /** Ctrl+↑/↓：只移动焦点，不改变选中与锚点。 */
  moveFocus(visible: readonly SelectionItem[], direction: -1 | 1): void;
  /** Home/End：选中首行或末行。 */
  moveToEdge(visible: readonly SelectionItem[], edge: "start" | "end"): void;
  /** Space：切换当前焦点项的选中状态。 */
  toggleFocused(): void;
  /** Ctrl+A：只选当前可见行，不递归选中折叠隐藏的子项。 */
  selectAll(visible: readonly SelectionItem[]): void;
  /** 操作完成后把选区与焦点设为明确的最终对象（去重，焦点取第一项）；空数组等同清空。 */
  select(items: readonly SelectionItem[]): void;
}

const EMPTY: SelectionState = { selected: [], focus: null, anchor: null };

function contains(visible: readonly SelectionItem[], item: SelectionItem): boolean {
  return visible.some((candidate) => sameSelectionItem(candidate, item));
}

function sameItems(a: readonly SelectionItem[], b: readonly SelectionItem[]): boolean {
  return a.length === b.length && a.every((item, index) => sameSelectionItem(item, b[index]!));
}

function sameFocus(a: SelectionItem | null, b: SelectionItem | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return sameSelectionItem(a, b);
}

function sameState(a: SelectionState, b: SelectionState): boolean {
  return (
    sameItems(a.selected, b.selected) && sameFocus(a.focus, b.focus) && sameFocus(a.anchor, b.anchor)
  );
}

/** 按可见行顺序取闭区间范围；起点或终点不在可见行里时返回空数组。 */
export function selectionRange(
  visible: readonly SelectionItem[],
  from: SelectionItem,
  to: SelectionItem,
): SelectionItem[] {
  const fromIndex = visible.findIndex((item) => sameSelectionItem(item, from));
  const toIndex = visible.findIndex((item) => sameSelectionItem(item, to));
  if (fromIndex < 0 || toIndex < 0) {
    return [];
  }
  const start = Math.min(fromIndex, toIndex);
  const end = Math.max(fromIndex, toIndex);
  return visible.slice(start, end + 1);
}

/** 按目录段判断 path 是否位于 folder 内部（`工作` 与 `工作备份` 不是父子）。 */
export function isPathInsideFolder(folder: string, path: string): boolean {
  return folder !== "" && path.startsWith(`${folder}/`);
}

/** 路径的父目录；根目录对象返回 null。 */
export function parentFolderPath(path: string): string | null {
  const segments = path.split("/").filter((segment) => segment !== "");
  if (segments.length <= 1) {
    return null;
  }
  return segments.slice(0, -1).join("/");
}

/** 折叠动作是否会隐藏当前焦点行：折叠单个文件夹看它是否在内部，全部折叠看它是否不在顶层。 */
export function collapseHidesFocus(
  focus: SelectionItem | null,
  action: { kind: "folder"; path: string } | { kind: "all" },
): boolean {
  if (focus === null) {
    return false;
  }
  if (action.kind === "all") {
    return parentFolderPath(focus.path) !== null;
  }
  return isPathInsideFolder(action.path, focus.path);
}

export interface FocusableRowElement {
  focus(options?: { preventScroll?: boolean }): void;
  setAttribute(name: string, value: string): void;
}

/**
 * 折叠使焦点行被隐藏后，把 DOM 焦点交给裁剪后的最近可见父文件夹行，并临时标记焦点轮廓。
 * 调用方在折叠前根据焦点归属与折叠范围决定 restoreArmed；返回被聚焦的行供滚动定位。
 */
export function restoreHiddenRowFocus<T extends FocusableRowElement>(
  beforeFocus: SelectionItem | null,
  afterFocus: SelectionItem | null,
  restoreArmed: boolean,
  findRow: (item: SelectionItem) => T | null,
): T | null {
  if (!restoreArmed || beforeFocus === null || afterFocus === null) {
    return null;
  }
  if (sameSelectionItem(beforeFocus, afterFocus)) {
    return null;
  }
  const row = findRow(afterFocus);
  if (row === null) {
    return null;
  }
  row.focus({ preventScroll: true });
  row.setAttribute("data-focus-ring", "true");
  return row;
}

function unionSelection(
  base: readonly SelectionItem[],
  add: readonly SelectionItem[],
): SelectionItem[] {
  const keys = new Set(base.map(selectionKey));
  const next = [...base];
  for (const item of add) {
    const key = selectionKey(item);
    if (!keys.has(key)) {
      keys.add(key);
      next.push(item);
    }
  }
  return next;
}

function nearestVisibleFolderAncestor(
  path: string,
  visibleKeys: ReadonlySet<string>,
): SelectionItem | null {
  let parent = parentFolderPath(path);
  while (parent !== null) {
    const key = `folder|${parent}`;
    if (visibleKeys.has(key)) {
      return folderSelectionItem(parent);
    }
    parent = parentFolderPath(parent);
  }
  return null;
}

export function createSelectionStore(): SelectionStore {
  let state: SelectionState = EMPTY;
  const listeners = new Set<() => void>();

  function set(next: SelectionState): void {
    if (sameState(state, next)) {
      return;
    }
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return state;
    },

    click(item, visible, modifiers = {}) {
      const ctrl = modifiers.ctrl === true;
      const shift = modifiers.shift === true;

      if (shift) {
        const anchorVisible = state.anchor !== null && contains(visible, state.anchor);
        const base = anchorVisible ? state.anchor! : item;
        const range = selectionRange(visible, base, item);
        if (range.length === 0) {
          set({ selected: [item], focus: item, anchor: item });
          return;
        }
        set({
          selected: ctrl ? unionSelection(state.selected, range) : range,
          focus: item,
          anchor: anchorVisible ? state.anchor : item,
        });
        return;
      }

      if (ctrl) {
        const key = selectionKey(item);
        const exists = state.selected.some((selected) => selectionKey(selected) === key);
        set({
          selected: exists
            ? state.selected.filter((selected) => selectionKey(selected) !== key)
            : [...state.selected, item],
          focus: item,
          anchor: item,
        });
        return;
      }

      set({ selected: [item], focus: item, anchor: item });
    },

    selectForMenu(item) {
      const exists = state.selected.some((selected) => sameSelectionItem(selected, item));
      if (exists) {
        if (sameFocus(state.focus, item)) {
          return;
        }
        set({ ...state, focus: item });
        return;
      }
      set({ selected: [item], focus: item, anchor: item });
    },

    clear() {
      set(EMPTY);
    },

    clearSelection() {
      if (state.selected.length === 0 && state.anchor === null) {
        return;
      }
      set({ selected: [], focus: state.focus, anchor: null });
    },

    collapseFolder(folderPath) {
      if (folderPath === "") {
        return;
      }
      const hidden = (item: SelectionItem): boolean => isPathInsideFolder(folderPath, item.path);
      const selected = state.selected.filter((item) => !hidden(item));
      const focus =
        state.focus !== null && hidden(state.focus) ? folderSelectionItem(folderPath) : state.focus;
      const anchor = state.anchor !== null && hidden(state.anchor) ? null : state.anchor;
      set({ selected, focus, anchor });
    },

    pruneToVisible(visible) {
      const visibleKeys = new Set(visible.map(selectionKey));
      const selected = state.selected.filter((item) => visibleKeys.has(selectionKey(item)));
      let focus = state.focus;
      if (focus !== null && !visibleKeys.has(selectionKey(focus))) {
        focus = nearestVisibleFolderAncestor(focus.path, visibleKeys);
      }
      const anchor =
        state.anchor !== null && visibleKeys.has(selectionKey(state.anchor)) ? state.anchor : null;
      set({ selected, focus, anchor });
    },

    setFocus(item) {
      if (sameFocus(state.focus, item)) {
        return;
      }
      set({ ...state, focus: item });
    },

    move(visible, direction, extend) {
      if (visible.length === 0) {
        return;
      }
      const currentIndex =
        state.focus === null
          ? -1
          : visible.findIndex((item) => sameSelectionItem(item, state.focus!));
      let nextIndex: number;
      if (currentIndex < 0) {
        nextIndex = direction > 0 ? 0 : visible.length - 1;
      } else {
        nextIndex = currentIndex + direction;
        if (nextIndex < 0 || nextIndex >= visible.length) {
          return;
        }
      }
      const next = visible[nextIndex]!;
      if (!extend) {
        set({ selected: [next], focus: next, anchor: next });
        return;
      }
      const anchorVisible = state.anchor !== null && contains(visible, state.anchor);
      const base = anchorVisible ? state.anchor! : currentIndex >= 0 ? state.focus! : next;
      const range = selectionRange(visible, base, next);
      set({
        selected: range.length === 0 ? [next] : range,
        focus: next,
        anchor: anchorVisible ? state.anchor : base,
      });
    },

    moveFocus(visible, direction) {
      if (visible.length === 0) {
        return;
      }
      const currentIndex =
        state.focus === null
          ? -1
          : visible.findIndex((item) => sameSelectionItem(item, state.focus!));
      let nextIndex: number;
      if (currentIndex < 0) {
        nextIndex = direction > 0 ? 0 : visible.length - 1;
      } else {
        nextIndex = currentIndex + direction;
        if (nextIndex < 0 || nextIndex >= visible.length) {
          return;
        }
      }
      set({ ...state, focus: visible[nextIndex]! });
    },

    moveToEdge(visible, edge) {
      if (visible.length === 0) {
        return;
      }
      const item = edge === "start" ? visible[0]! : visible[visible.length - 1]!;
      set({ selected: [item], focus: item, anchor: item });
    },

    toggleFocused() {
      if (state.focus === null) {
        return;
      }
      const key = selectionKey(state.focus);
      const exists = state.selected.some((selected) => selectionKey(selected) === key);
      set({
        ...state,
        selected: exists
          ? state.selected.filter((selected) => selectionKey(selected) !== key)
          : [...state.selected, state.focus],
      });
    },

    selectAll(visible) {
      if (visible.length === 0) {
        return;
      }
      const first = visible[0]!;
      const focus = state.focus !== null && contains(visible, state.focus) ? state.focus : first;
      const anchor = state.anchor !== null && contains(visible, state.anchor) ? state.anchor : first;
      set({ selected: [...visible], focus, anchor });
    },

    select(items) {
      const selected: SelectionItem[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        const key = selectionKey(item);
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        selected.push(item);
      }
      const focus = selected[0] ?? null;
      set({ selected, focus, anchor: focus });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 把可见树行按同样的顺序转成选择项（文件夹行 + 笔记行）。 */
export function selectionItemsFromTreeRows<T extends { id: string; path: string }>(
  rows: readonly TreeRow<T>[],
): SelectionItem[] {
  return rows.map((row) =>
    row.kind === "folder" ? folderSelectionItem(row.path) : noteSelectionItem(row.row),
  );
}

/** 树模式下按折叠集合与可信目录枚举派生当前可见选择项；筛选模式直接由结果行映射笔记项。 */
export function selectionItemsInTree<T extends { id: string; path: string }>(
  rows: readonly T[],
  collapsed: ReadonlySet<string>,
  folders: readonly string[] = [],
): SelectionItem[] {
  return selectionItemsFromTreeRows(buildTree(rows, collapsed, folders));
}
