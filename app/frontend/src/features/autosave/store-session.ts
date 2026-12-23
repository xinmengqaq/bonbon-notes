import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { parseNoteKey } from "../../shared/target.ts";
import type { Note, NoteTarget } from "../../shared/types.ts";
import type { SaveFailureKind, Timers, AutosaveDeps, SaveFailure, CloseChoice } from "./store.ts";

export const DEBOUNCE_MS = 1500;

/** 失败后自动重试的间隔；三次用完才弹确认框。 */
export const RETRY_DELAYS = [1500, 3000, 6000];

const DEFAULT_TIMERS: Timers = {
  after(fn, ms) {
    return globalThis.setTimeout(fn, ms);
  },
  cancel(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function sameTarget(a: NoteTarget | undefined, b: NoteTarget): boolean {
  return (
    a !== undefined && a.id === b.id && a.path === b.path && a.baseMtime === b.baseMtime
  );
}

export function acceptedTarget(
  saved: Note | null | undefined,
  sent: NoteTarget,
  body: string,
): NoteTarget | null {
  if (saved === null || saved === undefined || typeof saved !== "object") {
    return null;
  }
  if (
    saved.id !== sent.id ||
    saved.path !== sent.path ||
    saved.body !== body ||
    typeof saved.mtime !== "number" ||
    !Number.isFinite(saved.mtime)
  ) {
    return null;
  }
  return { id: saved.id, path: saved.path, baseMtime: saved.mtime };
}

interface SaveStatus {
  clueVersionSeq: number;
  failureListSnapshot: readonly SaveFailure[] | null;
  /** 待回答的关窗确认框的 resolve；null 表示没有框。 */
  closeAnswer: ((choice: CloseChoice) => void) | null;
  /** 重试只收起确认框，关窗流程要延续到后端第二次 flush 的结果出来。 */
  closeFlow: boolean;
  disposed: boolean;
}

export function createSaveSession(deps: AutosaveDeps) {
  const status: SaveStatus = {
    clueVersionSeq: 0, failureListSnapshot: null, closeAnswer: null, closeFlow: false, disposed: false,
  };
  const timers = deps.timers ?? DEFAULT_TIMERS;
  /** 每篇上一次确认落盘的正文；第一次用到时从缓存确认副本取。 */
  const baseline = new Map<string, string>();
  /** 每个目标当前确认的版本快照；只有合法的本地保存/响应/外部同步才推进。 */
  const targets = new Map<string, NoteTarget>();
  const saving = new Set<string>();
  const failures = new Map<string, SaveFailure>();
  const retries = new Map<string, number>();
  /** 每个键当前待触发的定时器；改名时原对象一起迁移，回调按最新 key 触发并保留剩余间隔。 */
  const scheduled = new Map<string, { key: string; handle: unknown }>();
  const queued = new Set<string>();
  const inflight = new Map<string, Promise<boolean>>();
  /** 正在执行的尝试；forget/rename/dispose/冲突登记会把旧尝试标成失效，迟到回包不能再推进任何状态。 */
  const attempts = new Map<string, { key: string; alive: boolean }>();
  /** 有草稿时外部事件带来但尚未据以推进基线的磁盘侧线索。 */
  const externalClues = new Map<string, Note>();
  /** 外部线索版本：在途保存回包若跨过任何外部事件，不能清掉线索并宣称成功。 */
  const externalClueVersions = new Map<string, number>();
  /** 正在等待回包的冲突处理动作；按动作令牌记录当前键，改名时随失败记录迁移。 */
  const pendingActions = new Map<number, { key: string }>();
  let actionSeq = 0;
  const listeners = new Set<() => void>();

  function notify(): void {
    status.failureListSnapshot = null;
    for (const listener of listeners) {
      listener();
    }
  }

  function settleClose(choice: CloseChoice): void {
    const answer = status.closeAnswer;
    status.closeAnswer = null;
    if (choice !== "retry") {
      status.closeFlow = false;
    }
    if (answer === null) {
      return;
    }
    answer(choice);
    notify();
  }

  function baselineOf(key: string): string {
    const known = baseline.get(key);
    if (known !== undefined) {
      return known;
    }
    const saved = deps.savedOf(key);
    if (saved === undefined) return "";
    baseline.set(key, saved);
    return saved;
  }

  function isDirty(key: string): boolean {
    // 先取基线再比：null 也要让 flush 知道这一篇正等着落盘。
    if (!targets.has(key) && !baseline.has(key)) {
      const saved = deps.savedOf(key);
      return saved !== undefined && deps.draftOf(key) !== saved;
    }
    const saved = baselineOf(key);
    const draft = deps.draftOf(key);
    // 卡在图片上的正文也算脏：图片落盘后还要再存一次。
    return draft === null || draft !== saved;
  }

  function clearTimer(key: string): void {
    const timer = scheduled.get(key);
    if (timer !== undefined) {
      timers.cancel(timer.handle);
      scheduled.delete(key);
    }
  }

  function schedule(key: string, delay: number): void {
    clearTimer(key);
    const timer: { key: string; handle: unknown } = { key, handle: undefined };
    timer.handle = timers.after(() => {
      if (scheduled.get(timer.key) !== timer) {
        return;
      }
      scheduled.delete(timer.key);
      if (!status.disposed) {
        void attempt(timer.key, "auto");
      }
    }, delay);
    scheduled.set(key, timer);
  }

  function invalidateAttempt(key: string): void {
    const handle = attempts.get(key);
    if (handle !== undefined) {
      handle.alive = false;
      attempts.delete(key);
    }
  }

  function conflictKind(key: string): "external" | "missing" | null {
    const record = failures.get(key);
    if (record === undefined) {
      return null;
    }
    return record.kind === "external" || record.kind === "missing" ? record.kind : null;
  }

  function clearFailureFor(key: string): void {
    failures.delete(key);
    retries.delete(key);
  }

  function beginPendingAction(key: string): number {
    actionSeq += 1;
    pendingActions.set(actionSeq, { key });
    return actionSeq;
  }

  function migratePendingActions(oldKey: string, newKey: string): void {
    for (const entry of pendingActions.values()) {
      if (entry.key === oldKey) {
        entry.key = newKey;
      }
    }
  }

  function dropPendingActions(key: string): void {
    for (const [token, entry] of pendingActions) {
      if (entry.key === key) {
        pendingActions.delete(token);
      }
    }
  }

  function clearKeyState(key: string): void {
    clearTimer(key);
    invalidateAttempt(key);
    queued.delete(key);
    failures.delete(key);
    retries.delete(key);
    saving.delete(key);
    inflight.delete(key);
    baseline.delete(key);
    targets.delete(key);
    externalClues.delete(key);
    externalClueVersions.delete(key);
  }

  function knownTarget(key: string): NoteTarget | undefined {
    const current = targets.get(key);
    if (current !== undefined) {
      return { ...current };
    }
    const fallback = fallbackTarget(failures.get(key));
    if (fallback !== undefined) {
      return fallback;
    }
    const ref = parseNoteKey(key);
    return ref === null ? undefined : { ...ref, baseMtime: 0 };
  }

  function failureFields(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
    disk: Note | null,
  ): Omit<SaveFailure, "key" | "acknowledged"> {
    const previous = failures.get(key);
    const isConflict = kind === "external" || kind === "missing";
    return {
      id: target?.id ?? previous?.id ?? "",
      path: target?.path ?? previous?.path ?? "",
      title: deps.titleOf(key),
      message,
      code,
      kind,
      disk: isConflict ? (disk ?? externalClues.get(key) ?? previous?.disk ?? null) : null,
      pendingAction: previous?.pendingAction ?? null,
      actionError: null,
    };
  }

  function writeFailure(
    key: string,
    fields: Omit<SaveFailure, "key" | "acknowledged">,
    preserveAcknowledged: boolean,
  ): void {
    const previous = failures.get(key);
    failures.set(key, {
      key,
      ...fields,
      acknowledged: preserveAcknowledged && previous !== undefined ? previous.acknowledged : false,
    });
  }

  function handleAutoFailure(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
  ): void {
    const previous = failures.get(key);
    if (previous !== undefined) {
      // 手动重试期间保留同一条记录，只更新原因与错误码，不重复排队。
      const fields = failureFields(key, target, code, message, kind, previous.disk);
      writeFailure(key, { ...fields, disk: previous.disk }, true);
    }
    const used = retries.get(key) ?? 0;
    if (used < RETRY_DELAYS.length) {
      retries.set(key, used + 1);
      schedule(key, RETRY_DELAYS[used]!);
      return;
    }
    if (previous === undefined) {
      writeFailure(key, failureFields(key, target, code, message, kind, null), false);
    }
  }

  function recordAttemptFailure(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
  ): void {
    if (kind === "external" || kind === "missing") {
      clearTimer(key);
      queued.delete(key);
    }
    writeFailure(key, failureFields(key, target, code, message, kind, null), false);
  }

  function attempt(key: string, mode: "auto" | "flush"): Promise<boolean> {
    const running = inflight.get(key);
    if (running !== undefined) {
      if (mode === "auto") {
        queued.add(key);
        return running;
      }
      return running.then((ok) => {
        if (!ok) {
          return false;
        }
        return isDirty(key) ? attempt(key, "flush") : true;
      });
    }

    if (conflictKind(key) !== null) {
      return Promise.resolve(false);
    }

    const body = deps.draftOf(key);
    if (body === null) {
      const blocked = deps.blockedFailureOf?.(key) ?? null;
      const reason = blocked?.message ?? deps.blockedReasonOf?.(key) ?? null;
      if (reason === null) {
        // 图片还在上传：不排队、不标 saving，等 app 在上传完成后 touch。
        return Promise.resolve(false);
      }
      const code = blocked?.code ?? 0;
      const target = targets.get(key) ?? fallbackTarget(failures.get(key));
      if (mode === "auto") {
        handleAutoFailure(key, target, code, reason, "image");
        notify();
      } else {
        recordAttemptFailure(key, target, code, reason, "image");
        notify();
      }
      return Promise.resolve(false);
    }
    if (body === baselineOf(key)) {
      if (failures.has(key)) {
        clearFailureFor(key);
        notify();
      }
      return Promise.resolve(true);
    }
    const target = targets.get(key);
    if (target === undefined) {
      if (conflictKind(key) !== null) {
        return Promise.resolve(false);
      }
      const message = messageOf(undefined);
      if (mode === "auto") {
        handleAutoFailure(key, undefined, 0, message, "io");
      } else {
        recordAttemptFailure(key, undefined, 0, message, "io");
      }
      notify();
      return Promise.resolve(false);
    }

    saving.add(key);
    notify();
    const handle = { key, alive: true };
    attempts.set(key, handle);
    const sentTarget: NoteTarget = { ...target };
    const sentBaseline = baselineOf(key);
    const sentClueVersion = externalClueVersions.get(key) ?? 0;
    const promise = (async () => {
      let outcome: Outcome<Note>;
      try {
        outcome = await deps.save(target, body);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }

      // 尝试已失效（forget/rename/dispose/冲突登记或同键已被新尝试取代）：迟到回包不推进任何状态、不通知。
      if (!handle.alive || status.disposed || attempts.get(key) !== handle) {
        return false;
      }
      attempts.delete(key);
      saving.delete(key);
      inflight.delete(key);

      if (outcome.ok) {
        const nextTarget = acceptedTarget(outcome.data, sentTarget, body);
        const stale =
          nextTarget === null ||
          baseline.get(key) !== sentBaseline ||
          !sameTarget(targets.get(key), sentTarget) ||
          (externalClueVersions.get(key) ?? 0) !== sentClueVersion;
        if (stale) {
          // 请求期间确认副本被外部事件/新写入推进，或回包与请求/基线不一致：
          // 不推进基线/目标、不清掉外部线索，保留当前缓存结果并转入冲突态。
          recordAttemptFailure(key, sentTarget, 2004, messageOf(2004), "external");
          notify();
          return false;
        }
        baseline.set(key, body);
        clearFailureFor(key);
        externalClues.delete(key);
        externalClueVersions.delete(key);
        // 保存成功的同一目标版本推进基线，下一次保存仍用捕获的路径与最新版本。
        targets.set(key, nextTarget);
        if (deps.draftOf(key) !== body && mode === "auto") {
          schedule(key, DEBOUNCE_MS);
        }
      } else {
        const code = typeof outcome.code === "number" ? outcome.code : 0;
        const kind = code === 2004 ? "external" : code === 1001 ? "missing" : "io";
        if (kind === "external" || kind === "missing") {
          recordAttemptFailure(key, target, code, outcome.message, kind);
        } else if (mode === "auto") {
          handleAutoFailure(key, target, code, outcome.message, "io");
        } else {
          // 关窗这一刻失败不再排重试：窗口留不留由后端决定，页面只回答没存完。
          recordAttemptFailure(key, target, code, outcome.message, "io");
        }
      }

      notify();
      if (queued.delete(key) && !status.disposed) {
        clearTimer(key);
        void attempt(key, "auto");
      }
      return outcome.ok;
    })();

    inflight.set(key, promise);
    return promise;
  }

  function fallbackTarget(record: SaveFailure | undefined): NoteTarget | undefined {
    return record === undefined || record.id === "" || record.path === ""
      ? undefined
      : { id: record.id, path: record.path, baseMtime: 0 };
  }

  function currentFailure(): SaveFailure | null {
    for (const record of failures.values()) {
      if (!record.acknowledged) {
        return record;
      }
    }
    return null;
  }

  return {
    status, deps, timers, baseline, targets, saving, failures, retries, scheduled, queued,
    inflight, attempts, externalClues, externalClueVersions, pendingActions, notify,
    baselineOf, isDirty, clearTimer, schedule, invalidateAttempt, conflictKind,
    clearFailureFor, beginPendingAction, migratePendingActions, dropPendingActions,
    clearKeyState, knownTarget, attempt, currentFailure, listeners, settleClose, writeFailure,
  };
}

export type SaveSession = ReturnType<typeof createSaveSession>;
