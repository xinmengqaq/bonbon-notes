/*
 * 目录选择窗口（移动/复制目标）的纯逻辑：只列文件夹的树行、不可选目标判定与窗口会话状态。
 * 不做搜索框，不画层级引导线；新建文件夹复用后端 CleanTitle/重名规则，失败保留输入。
 */
import type { Outcome } from "../../shared/call.ts";
import { folderCreateMessageOf, messageOf } from "../../shared/errors.ts";
import type { CreateFolderData } from "../../shared/types.ts";
import { folderDialogErrorField } from "./folderDialog.ts";
import type { CreateFolderRequest, FolderDialogErrorField } from "./folderDialog.ts";
import { mergeSelection } from "./operations.ts";
import { isPathInsideFolder } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";
import { ROOT_LOCATION_LABEL, folderAncestorsOf, parentDirOf } from "./tree.ts";

export type FolderPickerOp = "move" | "copy";

export type PickerDisableReason = "self" | "inside" | "current";

export interface FolderPickerRow {
  readonly path: string;
  readonly name: string;
  /** 根目录为 0，顶层文件夹为 1，依此类推。 */
  readonly depth: number;
  readonly expanded: boolean;
  readonly hasChildren: boolean;
  readonly disabled: boolean;
  readonly reason: PickerDisableReason | null;
}

interface FolderNode {
  name: string;
  path: string;
  depth: number;
  folders: Map<string, FolderNode>;
}

const FOLDER_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** 目录选择窗口的视觉缩进档位上限：窗口比侧栏宽，仍限制深层路径挤压名称。 */
export const MAX_PICKER_INDENT = 4;

export function pickerIndentOf(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 0) {
    return 0;
  }
  return Math.min(Math.floor(depth), MAX_PICKER_INDENT);
}

function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}

/**
 * 某个目录能否作为移动/复制目标：
 * - 选中的文件夹自身与它的后代对移动和复制都不可选（后端同样拒绝把目标放进源内）；
 * - 移动时若所有顶层对象都已在目标目录（原位置，操作只会是 noop）也禁用；
 * - 复制允许同目录（后端会自动编号），多选只要部分对象需要移动/复制也不禁用目标。
 */
export function pickerTargetReason(
  path: string,
  op: FolderPickerOp,
  items: readonly SelectionItem[],
): PickerDisableReason | null {
  const merged = mergeSelection(items);
  for (const folder of merged.folders) {
    if (path === folder) {
      return "self";
    }
    if (isPathInsideFolder(folder, path)) {
      return "inside";
    }
  }
  if (op === "move") {
    const top: string[] = [...merged.folders, ...merged.notes.map((item) => item.path)];
    if (top.length > 0 && top.every((itemPath) => parentDirOf(itemPath) === path)) {
      return "current";
    }
  }
  return null;
}

/**
 * 从可信目录枚举派生窗口里的文件夹树（含工作区根目录行）：每一级按名称自然排序，
 * 折叠只隐藏子目录；禁用目标保留行但不可选。
 */
export function pickerRows(
  folders: readonly string[],
  collapsed: ReadonlySet<string>,
  op: FolderPickerOp,
  items: readonly SelectionItem[],
): FolderPickerRow[] {
  const root: FolderNode = {
    name: ROOT_LOCATION_LABEL,
    path: "",
    depth: 0,
    folders: new Map(),
  };
  function ensureFolder(segments: string[]): void {
    let node = root;
    for (let index = 0; index < segments.length; index += 1) {
      const name = segments[index]!;
      let child = node.folders.get(name);
      if (child === undefined) {
        child = {
          name,
          path: segments.slice(0, index + 1).join("/"),
          depth: index + 1,
          folders: new Map(),
        };
        node.folders.set(name, child);
      }
      node = child;
    }
  }
  for (const folder of folders) {
    const segments = segmentsOf(folder);
    if (segments.length > 0) {
      ensureFolder(segments);
    }
  }

  const rows: FolderPickerRow[] = [];
  function emit(node: FolderNode): void {
    const reason = pickerTargetReason(node.path, op, items);
    const expanded = !collapsed.has(node.path);
    rows.push({
      path: node.path,
      name: node.name,
      depth: node.depth,
      expanded,
      hasChildren: node.folders.size > 0,
      disabled: reason !== null,
      reason,
    });
    if (!expanded) {
      return;
    }
    const children = [...node.folders.values()].sort((a, b) => {
      const byName = FOLDER_COLLATOR.compare(a.name, b.name);
      return byName !== 0 ? byName : a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    for (const child of children) {
      emit(child);
    }
  }
  emit(root);
  return rows;
}

/** 行内新建文件夹的输入行插在父目录行之后、作为它的第一个子项；返回缩进层级。 */
export function pickerCreateDepth(
  rows: readonly FolderPickerRow[],
  parent: string,
): number {
  const row = rows.find((entry) => entry.path === parent);
  return row === undefined ? 0 : row.depth + 1;
}

export interface FolderPickerCreating {
  readonly parent: string;
  readonly name: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly errorField: FolderDialogErrorField;
}

export interface FolderPickerState {
  readonly open: boolean;
  readonly op: FolderPickerOp | null;
  readonly items: readonly SelectionItem[];
  readonly folders: readonly string[];
  readonly collapsed: ReadonlySet<string>;
  /** 已选目标目录；null 表示尚未选择，空串表示工作区根目录。 */
  readonly selected: string | null;
  readonly creating: FolderPickerCreating | null;
}

export interface FolderPickerStore {
  get(): FolderPickerState;
  /** 打开窗口；op 决定禁用原位置与标题/按钮文案。 */
  open(op: FolderPickerOp, items: readonly SelectionItem[], folders: readonly string[]): void;
  close(): void;
  toggle(path: string): void;
  select(path: string): void;
  /** 在当前目标目录下开始行内新建文件夹；未选目标时在根目录下新建。 */
  startCreate(): void;
  setCreateName(name: string): void;
  /** 成功后把新文件夹加入列表、展开并选中为目标；失败保留输入并显示错误。 */
  submitCreate(): Promise<string | null>;
  cancelCreate(): void;
  subscribe(listener: () => void): () => void;
}

const CLOSED: FolderPickerState = {
  open: false,
  op: null,
  items: [],
  folders: [],
  collapsed: new Set(),
  selected: null,
  creating: null,
};

function validCreatedPath(path: unknown): path is string {
  return typeof path === "string" && path !== "";
}

/** 把 parent 及它的全部祖先从折叠集合中去掉，保证新建输入行与新目录可见。 */
function expandFor(collapsed: ReadonlySet<string>, parent: string): Set<string> {
  const next = new Set(collapsed);
  next.delete("");
  if (parent !== "") {
    for (const ancestor of folderAncestorsOf(parent)) {
      next.delete(ancestor);
    }
    next.delete(parent);
  }
  return next;
}

function selectablePath(
  state: FolderPickerState,
  path: string,
): boolean {
  if (state.op === null) {
    return false;
  }
  if (path !== "" && !state.folders.includes(path)) {
    return false;
  }
  return pickerTargetReason(path, state.op, state.items) === null;
}

export function createFolderPickerStore(createFolder: CreateFolderRequest): FolderPickerStore {
  let state: FolderPickerState = CLOSED;
  const listeners = new Set<() => void>();

  function set(next: FolderPickerState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return state;
    },

    open(op, items, folders) {
      set({
        open: true,
        op,
        items: [...items],
        folders: [...folders],
        collapsed: new Set(),
        selected: null,
        creating: null,
      });
    },

    close() {
      if (!state.open || state.creating?.pending === true) {
        return;
      }
      set(CLOSED);
    },

    toggle(path) {
      if (!state.open || state.creating?.pending === true) {
        return;
      }
      const next = new Set(state.collapsed);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      set({ ...state, collapsed: next });
    },

    select(path) {
      if (!state.open || state.creating?.pending === true) {
        return;
      }
      if (!selectablePath(state, path)) {
        return;
      }
      if (state.selected === path) {
        return;
      }
      const creating = state.creating;
      set({
        ...state,
        selected: path,
        ...(creating === null
          ? {}
          : {
              collapsed: expandFor(state.collapsed, path),
              creating: { ...creating, parent: path, error: null, errorField: null },
            }),
      });
    },

    startCreate() {
      if (!state.open || state.creating?.pending === true) {
        return;
      }
      const parent = state.selected ?? "";
      set({
        ...state,
        collapsed: expandFor(state.collapsed, parent),
        creating: {
          parent,
          name: "",
          pending: false,
          error: null,
          errorField: null,
        },
      });
    },

    setCreateName(name) {
      const creating = state.creating;
      if (!state.open || creating === null || creating.pending || creating.name === name) {
        return;
      }
      set({
        ...state,
        creating: { ...creating, name, error: null, errorField: null },
      });
    },

    async submitCreate() {
      const creating = state.creating;
      if (!state.open || creating === null || creating.pending) {
        return null;
      }
      const pending: FolderPickerCreating = {
        ...creating,
        pending: true,
        error: null,
        errorField: null,
      };
      set({ ...state, creating: pending });
      let outcome: Outcome<CreateFolderData>;
      try {
        outcome = await createFolder(creating.parent, creating.name);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }
      if (!state.open || state.creating !== pending) {
        return null;
      }
      if (outcome.ok) {
        const path = outcome.data?.path;
        if (!validCreatedPath(path)) {
          set({
            ...state,
            creating: {
              ...pending,
              pending: false,
              error: messageOf(undefined),
              errorField: null,
            },
          });
          return null;
        }
        const folders = state.folders.includes(path)
          ? state.folders
          : [...state.folders, path];
        set({
          ...state,
          folders,
          collapsed: expandFor(state.collapsed, path),
          selected: path,
          creating: null,
        });
        return path;
      }
      set({
        ...state,
        creating: {
          ...pending,
          pending: false,
          error: folderCreateMessageOf(outcome.code, outcome.message),
          errorField: folderDialogErrorField(outcome.code),
        },
      });
      return null;
    },

    cancelCreate() {
      if (!state.open || state.creating === null || state.creating.pending) {
        return;
      }
      set({ ...state, creating: null });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
