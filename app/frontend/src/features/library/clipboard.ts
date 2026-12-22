/*
 * 会话内目录剪贴板：复制/剪切只缓存归并后的目标快照，不提前在磁盘上创建副本或移动；
 * 粘贴时再由根层经预检/提交走同一套 CopyItems 或 MoveItems。换库/解绑随会话换新，不持久化正文。
 */
import { mergeSelection } from "./operations.ts";
import { parentFolderPath, selectionKey } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";

export type ClipboardOp = "copy" | "cut";

export interface ClipboardState {
  readonly gen: number;
  readonly items: readonly SelectionItem[];
  /** 粘贴时执行复制还是移动；剪切项在目录里显示待移动状态。 */
  readonly op: ClipboardOp;
  /** 每次复制/剪切/清空/移除递增；异步粘贴据此确认剪贴板没有被另一次操作替换。 */
  readonly revision: number;
}

export interface ClipboardStore {
  get(): ClipboardState;
  subscribe(listener: () => void): () => void;
  /** 缓存归并后的选择；空选择或无效代际返回 0，否则返回实际缓存的目标数。 */
  copy(gen: number, items: readonly SelectionItem[]): number;
  /** 缓存归并后的剪切快照；粘贴时按移动执行，成功后清空、失败保留。 */
  cut(gen: number, items: readonly SelectionItem[]): number;
  clear(): void;
  /** 拖拽移动成功后，把已经移动的剪切项移出剪贴板；不再有待移动项时清空。 */
  forgetCut(gen: number, moved: readonly SelectionItem[]): void;
}

const EMPTY: ClipboardState = { gen: 0, items: [], op: "copy", revision: 0 };

/** 归并父子并去重，同时保留原选择顺序；夹内被选中项不单独进剪贴板。 */
export function normalizeClipboardItems(items: readonly SelectionItem[]): SelectionItem[] {
  const merged = mergeSelection(items);
  const folders = new Set(merged.folders);
  const notes = new Set(merged.notes.map(selectionKey));
  const out: SelectionItem[] = [];
  for (const item of items) {
    if (item.kind === "folder") {
      if (folders.delete(item.path)) {
        out.push(item);
      }
      continue;
    }
    const key = selectionKey(item);
    if (notes.delete(key)) {
      out.push(item);
    }
  }
  return out;
}

/** 剪贴板是否可用于当前库代际；换库后旧内容不再可粘贴。 */
export function clipboardAvailable(state: ClipboardState, gen: number): boolean {
  return gen > 0 && state.gen === gen && state.items.length > 0;
}

/** 当前库代际下是否有待移动的剪切内容（目录行据此显示待移动状态，Esc 据此取消剪切）。 */
export function clipboardCutAvailable(state: ClipboardState, gen: number): boolean {
  return clipboardAvailable(state, gen) && state.op === "cut";
}

/** 剪切粘贴成功后是否应清空剪贴板：只认本次提交捕获的代际与修订号，避免误清期间新复制/剪切的内容。 */
export function clipboardSettledCut(
  state: ClipboardState,
  gen: number,
  revision: number,
): boolean {
  return (
    gen > 0 &&
    state.op === "cut" &&
    state.gen === gen &&
    state.revision === revision &&
    state.items.length > 0
  );
}

/** Ctrl+V 或未指定目标时的粘贴目录：文件夹自身、笔记所在目录或根目录。 */
export function pasteTargetFor(focus: SelectionItem | null): string {
  if (focus === null || focus.kind === "folder") {
    return focus?.path ?? "";
  }
  return parentFolderPath(focus.path) ?? "";
}

export function createClipboardStore(): ClipboardStore {
  let state: ClipboardState = EMPTY;
  const listeners = new Set<() => void>();

  function set(next: ClipboardState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function write(op: ClipboardOp, gen: number, items: readonly SelectionItem[]): number {
    if (gen <= 0) {
      return 0;
    }
    const normalized = normalizeClipboardItems(items);
    if (normalized.length === 0) {
      return 0;
    }
    set({ gen, items: normalized, op, revision: state.revision + 1 });
    return normalized.length;
  }

  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    copy(gen, items) {
      return write("copy", gen, items);
    },
    cut(gen, items) {
      return write("cut", gen, items);
    },
    clear() {
      if (state.items.length === 0 && state.gen === 0) {
        return;
      }
      set({ gen: 0, items: [], op: "copy", revision: state.revision + 1 });
    },
    forgetCut(gen, moved) {
      if (state.op !== "cut" || state.gen !== gen || gen <= 0 || moved.length === 0) {
        return;
      }
      const keys = new Set(moved.map(selectionKey));
      const remaining = state.items.filter((item) => !keys.has(selectionKey(item)));
      if (remaining.length === state.items.length) {
        return;
      }
      if (remaining.length === 0) {
        set({ gen: 0, items: [], op: "copy", revision: state.revision + 1 });
        return;
      }
      set({
        gen: state.gen,
        items: remaining,
        op: "cut",
        revision: state.revision + 1,
      });
    },
  };
}
