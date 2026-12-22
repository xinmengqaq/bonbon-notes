/*
 * 目录拖拽的纯逻辑：拖拽来源快照、投放目标解析、禁止目标判定、
 * 悬停展开/边缘自动滚动的计时器与一次性投放认领。原生拖放事件接线在 Library.tsx。
 * 禁止目标规则直接复用目录选择窗口的 pickerTargetReason，不另写一套移动/复制判定。
 */
import { normalizeClipboardItems } from "./clipboard.ts";
import { pickerTargetReason } from "./folderPicker.ts";
import type { PickerDisableReason } from "./folderPicker.ts";
import { sameSelectionItem } from "./selection.ts";
import type { SelectionItem, SelectionState } from "./selection.ts";
import { parentDirOf } from "./tree.ts";

export const LIBRARY_DRAG_MIME = "application/x-tangzhi-library";
export const DRAG_HOVER_EXPAND_MS = 650;
export const DRAG_AUTOSCROLL_EDGE = 28;
export const DRAG_AUTOSCROLL_MAX = 12;

export interface DragStartPlan {
  readonly items: readonly SelectionItem[];
  /** 拖拽未选中行时先把它单选，视觉选区与拖拽内容一致。 */
  readonly selectRow: boolean;
}

/** 拖拽已选中行带走归并后的整个选区；拖未选中行只对该项发起。 */
export function dragStartPlan(state: SelectionState, row: SelectionItem): DragStartPlan {
  const selected = state.selected.some((item) => sameSelectionItem(item, row));
  if (selected) {
    return { items: normalizeClipboardItems(state.selected), selectRow: false };
  }
  return { items: [row], selectRow: true };
}

/** 投放行对应的目标目录：文件夹自身；笔记归入所在目录；根目录笔记归入根 ""。 */
export function dropDestinationOf(kind: "folder" | "note", path: string): string {
  return kind === "folder" ? path : parentDirOf(path);
}

export type DragDropReason = PickerDisableReason | "empty";

/** 拖放到目标目录的禁止原因；复用目录选择窗口的自身/后代/原位置规则，复制允许同目录。 */
export function dragDropReason(
  items: readonly SelectionItem[],
  dest: string,
  op: "move" | "copy",
): DragDropReason | null {
  if (items.length === 0) {
    return "empty";
  }
  return pickerTargetReason(dest, op, items);
}

export function dragDropAllowed(
  items: readonly SelectionItem[],
  dest: string,
  op: "move" | "copy",
): boolean {
  return dragDropReason(items, dest, op) === null;
}

export interface DragSession {
  readonly id: number;
  readonly items: readonly SelectionItem[];
  /** 同一次拖拽只认领一次投放；重复 drop 不再提交。 */
  submitted: boolean;
  cancelled: boolean;
}

export function createDragSession(
  id: number,
  items: readonly SelectionItem[],
): DragSession {
  return { id, items: [...items], submitted: false, cancelled: false };
}

/** 认领一次投放：已提交或已取消的会话返回 null，重复落下不会二次提交。 */
export function claimDragDrop(session: DragSession | null): DragSession | null {
  if (session === null || session.submitted || session.cancelled) {
    return null;
  }
  session.submitted = true;
  return session;
}

export function cancelDragSession(session: DragSession | null): void {
  if (session !== null) {
    session.cancelled = true;
  }
}

export interface TimerHost {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultTimers: TimerHost = {
  setTimeout(callback, ms) {
    return globalThis.setTimeout(callback, ms);
  },
  clearTimeout(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
  },
};

export interface DragHoverExpander {
  /** 悬停一个折叠文件夹：同一路径不重计时，换目标重新计时，延迟后只展开一次。 */
  hover(path: string): void;
  cancel(): void;
  dispose(): void;
}

export function createDragHoverExpander(
  expand: (path: string) => void,
  delayMs: number = DRAG_HOVER_EXPAND_MS,
  timers: TimerHost = defaultTimers,
): DragHoverExpander {
  let pending: string | null = null;
  let handle: unknown = null;

  function clear(): void {
    if (handle !== null) {
      timers.clearTimeout(handle);
      handle = null;
    }
    pending = null;
  }

  return {
    hover(path) {
      if (path === "" || path === pending) {
        return;
      }
      clear();
      pending = path;
      handle = timers.setTimeout(() => {
        const target = pending;
        handle = null;
        pending = null;
        if (target !== null) {
          expand(target);
        }
      }, delayMs);
    },
    cancel: clear,
    dispose: clear,
  };
}

/**
 * 拖到列表上下边缘时每帧滚动的位移（像素）：负值向上、正值向下；
 * 离边缘越近越快，离开边缘区间返回 0。
 */
export function autoScrollVelocity(
  pointerY: number,
  top: number,
  bottom: number,
  edge: number = DRAG_AUTOSCROLL_EDGE,
  max: number = DRAG_AUTOSCROLL_MAX,
): number {
  if (!(bottom > top) || edge <= 0 || max <= 0) {
    return 0;
  }
  const topDistance = pointerY - top;
  if (topDistance < edge) {
    const strength = Math.min(1, Math.max(0, (edge - topDistance) / edge));
    return -Math.max(1, Math.round(max * strength));
  }
  const bottomDistance = bottom - pointerY;
  if (bottomDistance < edge) {
    const strength = Math.min(1, Math.max(0, (edge - bottomDistance) / edge));
    return Math.max(1, Math.round(max * strength));
  }
  return 0;
}

export interface DragAutoScrollScheduler {
  request(callback: () => void): unknown;
  cancel(handle: unknown): void;
}

const defaultScheduler: DragAutoScrollScheduler = {
  request(callback) {
    return typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => callback())
      : globalThis.setTimeout(callback, 16);
  },
  cancel(handle) {
    if (typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(handle as number);
    } else {
      globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>);
    }
  },
};

export interface DragAutoScroller {
  /** 设置每帧滚动位移；0 停止，非 0 启动单一循环，重复设置不会叠加循环。 */
  setVelocity(velocity: number): void;
  stop(): void;
}

export function createDragAutoScroller(
  scrollBy: (dy: number) => void,
  schedule: DragAutoScrollScheduler = defaultScheduler,
): DragAutoScroller {
  let velocity = 0;
  let handle: unknown = null;

  function tick(): void {
    handle = null;
    if (velocity === 0) {
      return;
    }
    scrollBy(velocity);
    handle = schedule.request(tick);
  }

  function stop(): void {
    velocity = 0;
    if (handle !== null) {
      schedule.cancel(handle);
      handle = null;
    }
  }

  return {
    setVelocity(next) {
      velocity = Number.isFinite(next) ? next : 0;
      if (velocity === 0) {
        stop();
        return;
      }
      if (handle === null) {
        handle = schedule.request(tick);
      }
    },
    stop,
  };
}
