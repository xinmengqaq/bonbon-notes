import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { Note, SavePhase } from "../../shared/types.ts";

const DEBOUNCE_MS = 1500;

/** 失败后自动重试的间隔；三次用完才弹确认框。 */
const RETRY_DELAYS = [1500, 3000, 6000];

export interface Timers {
  after(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

const DEFAULT_TIMERS: Timers = {
  after(fn, ms) {
    return globalThis.setTimeout(fn, ms);
  },
  cancel(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface AutosaveDeps {
  /** 发 SaveBody；由 api/mutation.ts 负责乐观更新与回滚。 */
  save(id: string, body: string): Promise<Outcome<Note>>;
  /** 编辑器里这一刻要落盘的正文；null 表示正文卡在没上传完的图片上。 */
  draftOf(id: string): string | null;
  /** draftOf 为 null 时解释原因；还在上传就回 null，等图片落盘后再 touch。 */
  blockedReasonOf?(id: string): string | null;
  /** 上一次确认落盘的正文；用来判断脏不脏。 */
  savedOf(id: string): string | undefined;
  /** 弹确认框时告诉用户是哪一篇。 */
  titleOf(id: string): string;
  timers?: Timers;
}

export interface SaveFailure {
  id: string;
  title: string;
  message: string;
}

/** 关窗确认框的三个回答；后端的关窗握手只认这三个字符串。 */
export type CloseChoice = "retry" | "close" | "cancel";

export interface AutosaveStore {
  /** 用户刚输入过：1.5 秒后保存这一篇。 */
  touch(id: string): void;
  /** Ctrl+S：立刻保存，不等防抖。 */
  saveNow(id: string): void;
  /** 确认框的重试。 */
  retry(): void;
  /** 确认框的取消：收起对话框，未保存标记留着。 */
  dismiss(): void;
  /**
   * 删除成功后清掉这篇的定时器、重试与失败框。
   * 在途保存不动：删除和它排在同一 id 的队列里，会先结束。
   */
  forget(id: string): void;
  /**
   * 外部改动已经同步进副本（没有草稿冲突时由 app 调用）：把落盘基线换成外部正文，
   * 停掉这篇的定时与失败状态。不换基线，外部更新会被当成未保存的草稿。
   */
  acceptExternal(id: string, body: string): void;
  /** 关窗前把没保存的都写一遍；全部成功才回 true。 */
  flush(): Promise<boolean>;
  /**
   * 关窗失败后弹确认框并等用户回答；重复调用时旧的 Promise 按 cancel 收尾。
   * 页面在这里可能要等很久，不设超时。
   */
  askClose(): Promise<CloseChoice>;
  /** 用户点了按钮：交出回答并收起确认框。 */
  answerClose(choice: CloseChoice): void;
  /** 当前是否有待回答的关窗确认框。 */
  closePrompt(): boolean;
  /**
   * 关窗流程是否还在进行：从第一次 askClose 开始，重试后的第二次 flush 期间仍为 true。
   * 保存失败框靠它保持隐藏，不能只看 closePrompt。
   */
  closeInProgress(): boolean;
  phaseOf(id: string): SavePhase;
  failure(): SaveFailure | null;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

/**
 * 保存策略：停止输入 1.5 秒发一次，失败按 1.5s / 3s / 6s 重试三次。
 * 是否脏由「编辑器正文 vs 上次确认落盘的正文」决定：请求期间又输入时，成功后仍是脏的。
 */
export function createAutosaveStore(deps: AutosaveDeps): AutosaveStore {
  const timers = deps.timers ?? DEFAULT_TIMERS;
  /** 每篇上一次落盘的正文；第一次用到时从副本取。 */
  const baseline = new Map<string, string>();
  const saving = new Set<string>();
  const failed = new Set<string>();
  const retries = new Map<string, number>();
  const scheduled = new Map<string, unknown>();
  const queued = new Set<string>();
  const inflight = new Map<string, Promise<boolean>>();
  const listeners = new Set<() => void>();
  let failure: SaveFailure | null = null;
  /** 待回答的关窗确认框的 resolve；null 表示没有框。 */
  let closeAnswer: ((choice: CloseChoice) => void) | null = null;
  /**
   * 关窗流程进行中：第一次 askClose 置 true，只有 cancel / close / dispose 结束。
   * 重试只收起确认框，流程要延续到后端第二次 flush 的结果出来。
   */
  let closeFlow = false;
  let disposed = false;

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function settleClose(choice: CloseChoice): void {
    const answer = closeAnswer;
    closeAnswer = null;
    if (choice !== "retry") {
      closeFlow = false;
    }
    if (answer === null) {
      return;
    }
    answer(choice);
    notify();
  }

  function baselineOf(id: string): string {
    const known = baseline.get(id);
    if (known !== undefined) {
      return known;
    }
    const saved = deps.savedOf(id) ?? "";
    baseline.set(id, saved);
    return saved;
  }

  function isDirty(id: string): boolean {
    // 先取基线再比：null 也要让 flush 知道这一篇正等着落盘。
    const saved = baselineOf(id);
    const draft = deps.draftOf(id);
    // 卡在图片上的正文也算脏：图片落盘后还要再存一次。
    return draft === null || draft !== saved;
  }

  function clearTimer(id: string): void {
    if (scheduled.has(id)) {
      timers.cancel(scheduled.get(id));
      scheduled.delete(id);
    }
  }

  function schedule(id: string, delay: number): void {
    clearTimer(id);
    scheduled.set(
      id,
      timers.after(() => {
        scheduled.delete(id);
        if (!disposed) {
          void attempt(id, "auto");
        }
      }, delay),
    );
  }

  function fail(id: string, message: string): void {
    const used = retries.get(id) ?? 0;
    if (used < RETRY_DELAYS.length) {
      retries.set(id, used + 1);
      schedule(id, RETRY_DELAYS[used]!);
      return;
    }
    failed.add(id);
    if (failure === null) {
      failure = { id, title: deps.titleOf(id), message };
    }
    notify();
  }

  function attempt(id: string, mode: "auto" | "flush"): Promise<boolean> {
    const running = inflight.get(id);
    if (running !== undefined) {
      if (mode === "auto") {
        queued.add(id);
        return running;
      }
      return running.then((ok) => {
        if (!ok) {
          return false;
        }
        return isDirty(id) ? attempt(id, "flush") : true;
      });
    }

    const body = deps.draftOf(id);
    if (body === null) {
      const reason = deps.blockedReasonOf?.(id) ?? null;
      if (reason === null) {
        // 图片还在上传：不排队、不标 saving，等 app 在上传完成后 touch。
        return Promise.resolve(false);
      }
      if (mode === "auto") {
        fail(id, reason);
      } else {
        failed.add(id);
      }
      notify();
      return Promise.resolve(false);
    }
    if (body === baselineOf(id)) {
      return Promise.resolve(true);
    }

    saving.add(id);
    notify();
    const promise = (async () => {
      let outcome: Outcome<Note>;
      try {
        outcome = await deps.save(id, body);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }

      saving.delete(id);
      inflight.delete(id);

      if (outcome.ok) {
        baseline.set(id, body);
        failed.delete(id);
        retries.delete(id);
        if (failure?.id === id) {
          failure = null;
        }
        if (deps.draftOf(id) !== body && mode === "auto") {
          schedule(id, DEBOUNCE_MS);
        }
      } else if (mode === "auto") {
        fail(id, outcome.message);
      } else {
        // 关窗这一刻失败不再排重试：窗口留不留由后端决定，页面只回答没存完。
        failed.add(id);
      }

      notify();
      if (queued.delete(id) && !disposed) {
        clearTimer(id);
        void attempt(id, "auto");
      }
      return outcome.ok;
    })();

    inflight.set(id, promise);
    return promise;
  }

  return {
    touch(id) {
      if (disposed) {
        return;
      }
      clearTimer(id);
      failed.delete(id);
      retries.delete(id);
      if (failure?.id === id) {
        failure = null;
      }
      if (!isDirty(id)) {
        notify();
        return;
      }
      schedule(id, DEBOUNCE_MS);
      notify();
    },

    saveNow(id) {
      if (disposed) {
        return;
      }
      clearTimer(id);
      failed.delete(id);
      retries.delete(id);
      if (failure?.id === id) {
        failure = null;
      }
      if (inflight.has(id)) {
        queued.add(id);
      } else {
        void attempt(id, "auto");
      }
      notify();
    },

    retry() {
      const target = failure;
      if (target === null || disposed) {
        return;
      }
      failure = null;
      failed.delete(target.id);
      retries.delete(target.id);
      clearTimer(target.id);
      void attempt(target.id, "auto");
      notify();
    },

    dismiss() {
      if (failure === null) {
        return;
      }
      failure = null;
      notify();
    },

    forget(id) {
      clearTimer(id);
      queued.delete(id);
      failed.delete(id);
      retries.delete(id);
      baseline.delete(id);
      if (failure?.id === id) {
        failure = null;
      }
      notify();
    },

    acceptExternal(id, body) {
      if (disposed) {
        return;
      }
      clearTimer(id);
      queued.delete(id);
      failed.delete(id);
      retries.delete(id);
      if (failure?.id === id) {
        failure = null;
      }
      baseline.set(id, body);
      notify();
    },

    async flush() {
      const ids = new Set<string>([...baseline.keys(), ...saving, ...inflight.keys()]);
      let all = true;

      for (const id of ids) {
        clearTimer(id);
        queued.delete(id);
        let ok = await attempt(id, "flush");
        clearTimer(id);
        if (ok && isDirty(id)) {
          ok = await attempt(id, "flush");
          clearTimer(id);
        }
        if (!ok) {
          all = false;
        }
      }

      return all;
    },

    askClose() {
      if (disposed) {
        // 没有页面可画框时给后端一个确定回答，别让关窗握手永远悬着。
        return Promise.resolve<CloseChoice>("cancel");
      }
      closeFlow = true;
      if (closeAnswer !== null) {
        closeAnswer("cancel");
        closeAnswer = null;
      }
      return new Promise<CloseChoice>((resolve) => {
        closeAnswer = resolve;
        notify();
      });
    },

    answerClose(choice) {
      settleClose(choice);
    },

    closePrompt() {
      return closeAnswer !== null;
    },

    closeInProgress() {
      return closeFlow;
    },

    phaseOf(id) {
      if (saving.has(id)) {
        return "saving";
      }
      if (failed.has(id)) {
        return "failed";
      }
      return isDirty(id) ? "dirty" : "saved";
    },

    failure() {
      return failure;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      disposed = true;
      closeFlow = false;
      settleClose("cancel");
      for (const handle of scheduled.values()) {
        timers.cancel(handle);
      }
      scheduled.clear();
    },
  };
}
