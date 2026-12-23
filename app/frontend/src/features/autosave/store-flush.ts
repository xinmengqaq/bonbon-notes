import { messageOf } from "../../shared/errors.ts";
import { noteKey } from "../../shared/target.ts";
import type { CloseChoice, AutosaveStore } from "./store.ts";
import type { SaveSession } from "./store-session.ts";

/** 删除前单篇保存最多补存两次：等待期间持续变化就停下，不无限追。 */
const MAX_TARGET_SAVE_PASSES = 2;

export function createFlushActions(session: SaveSession): Pick<AutosaveStore,
  "flush" | "flushTarget" | "askClose" | "answerClose" | "closePrompt"
  | "closeInProgress" | "phaseOf" | "failure" | "listFailures" | "hasConflict"
  | "reportConflict" | "observeExternal" | "subscribe" | "dispose"
> {
  const {
    status, deps, timers, baseline, targets, saving, failures, scheduled, queued, inflight,
    attempts, externalClues, externalClueVersions, pendingActions, listeners, notify,
    settleClose, baselineOf, isDirty, clearTimer, invalidateAttempt, conflictKind,
    clearFailureFor, writeFailure, attempt, currentFailure,
  } = session;

  return {
    async flush() {
      const keys = new Set<string>([
        ...baseline.keys(),
        ...targets.keys(),
        ...saving,
        ...inflight.keys(),
        ...failures.keys(),
      ]);
      let all = true;

      for (const key of keys) {
        clearTimer(key);
        queued.delete(key);
        if (conflictKind(key) !== null) {
          all = false;
          continue;
        }
        let ok = await attempt(key, "flush");
        clearTimer(key);
        if (ok && isDirty(key)) {
          ok = await attempt(key, "flush");
          clearTimer(key);
        }
        if (!ok) {
          all = false;
        }
      }

      return all;
    },

    async flushTarget(key) {
      if (status.disposed) {
        return { ok: false, code: 0, message: messageOf(undefined) };
      }
      const tracked =
        baseline.has(key) ||
        targets.has(key) ||
        saving.has(key) ||
        inflight.has(key) ||
        failures.has(key) ||
        attempts.has(key) ||
        scheduled.has(key) ||
        queued.has(key);
      if (!tracked) {
        return { ok: true };
      }
      const hadTarget = targets.has(key);
      clearTimer(key);
      queued.delete(key);
      let passes = 0;
      for (;;) {
        const record = failures.get(key);
        if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
          return { ok: false, code: record.code, message: record.message };
        }
        const draft = deps.draftOf(key);
        if (draft === null) {
          const blocked = deps.blockedFailureOf?.(key) ?? null;
          const reason = blocked?.message ?? deps.blockedReasonOf?.(key) ?? null;
          return {
            ok: false,
            code: blocked?.code ?? 0,
            message: reason ?? messageOf(undefined),
          };
        }
        if (!isDirty(key)) {
          if (failures.has(key)) {
            clearFailureFor(key);
            notify();
          }
          const target = targets.get(key);
          if (target === undefined) {
            if (hadTarget) {
              // 等待期间被改名/替换/忘记，不能再确认删除目标。
              return { ok: false, code: 0, message: messageOf(undefined) };
            }
            // 只是读取阶段初始化过基线、从没捕获过保存目标：由调用方用原目标继续。
            clearTimer(key);
            return { ok: true };
          }
          clearTimer(key);
          return { ok: true, target: { ...target } };
        }
        if (passes >= MAX_TARGET_SAVE_PASSES) {
          return { ok: false, code: 0, message: messageOf(undefined) };
        }
        passes += 1;
        const ok = await attempt(key, "flush");
        if (!ok) {
          const failure = failures.get(key);
          return {
            ok: false,
            code: failure?.code ?? 0,
            message: failure?.message ?? messageOf(undefined),
          };
        }
        if (!targets.has(key)) {
          return { ok: false, code: 0, message: messageOf(undefined) };
        }
      }
    },

    askClose() {
      if (status.disposed) {
        // 没有页面可画框时给后端一个确定回答，别让关窗握手永远悬着。
        return Promise.resolve<CloseChoice>("cancel");
      }
      status.closeFlow = true;
      if (status.closeAnswer !== null) {
        status.closeAnswer("cancel");
        status.closeAnswer = null;
      }
      return new Promise<CloseChoice>((resolve) => {
        status.closeAnswer = resolve;
        notify();
      });
    },

    answerClose(choice) {
      settleClose(choice);
    },

    closePrompt() {
      return status.closeAnswer !== null;
    },

    closeInProgress() {
      return status.closeFlow;
    },

    phaseOf(key) {
      if (saving.has(key)) {
        return "saving";
      }
      if (failures.has(key)) {
        return "failed";
      }
      return isDirty(key) ? "dirty" : "saved";
    },

    failure() {
      return currentFailure();
    },

    listFailures() {
      if (status.failureListSnapshot === null) {
        status.failureListSnapshot = [...failures.values()];
      }
      return status.failureListSnapshot;
    },

    hasConflict(key) {
      return conflictKind(key) !== null;
    },

    reportConflict(target, code = 2004, disk = null) {
      if (status.disposed) {
        return;
      }
      const key = noteKey(target);
      const previous = failures.get(key);
      if (!baseline.has(key)) {
        baselineOf(key);
      }
      if (!targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      queued.delete(key);
      invalidateAttempt(key);
      saving.delete(key);
      inflight.delete(key);
      const kind = code === 1001 ? "missing" : "external";
      const nextDisk = disk ?? externalClues.get(key) ?? previous?.disk ?? null;
      const preserveAck =
        previous !== undefined &&
        ((previous.kind === "external" && kind === "external") ||
          (previous.kind === "missing" && kind === "missing"));
      writeFailure(
        key,
        {
          id: target.id,
          path: target.path,
          title: deps.titleOf(key),
          message: messageOf(code),
          code,
          kind,
          disk: nextDisk,
          pendingAction: previous?.pendingAction ?? null,
          actionError: null,
        },
        preserveAck,
      );
      notify();
    },

    observeExternal(ref, disk) {
      if (status.disposed) {
        return;
      }
      const key = noteKey(ref);
      externalClueVersions.set(key, (status.clueVersionSeq += 1));
      if (disk === null) {
        return;
      }
      externalClues.set(key, disk);
      const record = failures.get(key);
      if (
        record !== undefined &&
        (record.kind === "external" || record.kind === "missing") &&
        record.disk !== disk
      ) {
        failures.set(key, { ...record, disk });
        notify();
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      status.disposed = true;
      status.closeFlow = false;
      settleClose("cancel");
      for (const handle of attempts.values()) {
        handle.alive = false;
      }
      attempts.clear();
      queued.clear();
      saving.clear();
      inflight.clear();
      pendingActions.clear();
      for (const timer of scheduled.values()) {
        timers.cancel(timer.handle);
      }
      scheduled.clear();
    },
  };
}
