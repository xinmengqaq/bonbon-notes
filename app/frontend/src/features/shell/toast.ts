import type { ToastTone } from "../../ui-kit/index.ts";

/** 默认显示时长；与旧 Toast 一致，一次性结果自动消失。 */
export const TOAST_DURATION_MS = 3600;

export interface ToastItem {
  message: string;
  tone: ToastTone;
}

export interface ToastTimers {
  after(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

const DEFAULT_TIMERS: ToastTimers = {
  after(fn, ms) {
    return globalThis.setTimeout(fn, ms);
  },
  cancel(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface ToastStore {
  /** 当前显示的一条；null 时没有提示。 */
  get(): ToastItem | null;
  /**
   * 一次性结果入队：没有显示中的提示就立即显示；
   * 与当前文案相同则合并且重置计时，已在队列里的同一文案不重复排队；其余按先后排队。
   */
  show(message: string, options?: { tone?: ToastTone }): void;
  subscribe(listener: () => void): () => void;
  /** 换会话/卸载时清空计时与队列。 */
  dispose(): void;
}

export interface ToastStoreOptions {
  durationMs?: number;
  timers?: ToastTimers;
}

/**
 * Toast 的队列与计时。同一时间只显示一条，避免堆叠遮挡关键操作；
 * 文案是合并依据，不依赖调用方去重。
 */
export function createToastStore(options: ToastStoreOptions = {}): ToastStore {
  const durationMs = options.durationMs ?? TOAST_DURATION_MS;
  const timers = options.timers ?? DEFAULT_TIMERS;
  let current: ToastItem | null = null;
  let timer: unknown = null;
  let disposed = false;
  const queue: ToastItem[] = [];
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function clearTimer(): void {
    if (timer !== null) {
      timers.cancel(timer);
      timer = null;
    }
  }

  function schedule(): void {
    clearTimer();
    timer = timers.after(() => {
      timer = null;
      const next = queue.shift();
      if (next === undefined) {
        current = null;
        notify();
        return;
      }
      current = next;
      schedule();
      notify();
    }, durationMs);
  }

  function begin(item: ToastItem): void {
    current = item;
    schedule();
    notify();
  }

  return {
    get() {
      return current;
    },

    show(message, options = {}) {
      if (disposed) {
        return;
      }
      const text = message.trim();
      if (text === "") {
        return;
      }
      const tone = options.tone ?? "default";
      if (current !== null && current.message === text) {
        // 同一条还在屏幕上：合并成一条并重新计时，不叠加也不重复排队。
        if (tone === "danger" && current.tone !== "danger") {
          current = { message: text, tone };
          schedule();
          notify();
          return;
        }
        schedule();
        return;
      }
      if (queue.some((item) => item.message === text)) {
        return;
      }
      const item: ToastItem = { message: text, tone };
      if (current === null) {
        begin(item);
        return;
      }
      queue.push(item);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      clearTimer();
      queue.length = 0;
      if (current !== null) {
        current = null;
        notify();
      }
    },
  };
}
