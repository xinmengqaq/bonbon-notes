import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { noteOf } from "../../shared/note.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { Note } from "../../shared/types.ts";
import type { AutosaveStore } from "./store.ts";
import type { SaveSession } from "./store-session.ts";
import { DEBOUNCE_MS } from "./store-session.ts";

export function createEditActions(session: SaveSession): Pick<AutosaveStore,
  "touch" | "saveNow" | "retry" | "dismiss" | "present" | "locate" | "forget"
  | "discard" | "acceptExternal" | "retarget" | "rename"
> {
  const {
    status, deps, timers, baseline, targets, saving, failures, retries, scheduled, queued,
    inflight, attempts, externalClues, externalClueVersions, pendingActions, notify,
    baselineOf, isDirty, clearTimer, schedule, invalidateAttempt, conflictKind,
    clearFailureFor, beginPendingAction, migratePendingActions, dropPendingActions,
    clearKeyState, knownTarget, attempt, currentFailure,
  } = session;

  return {
    touch(target) {
      if (status.disposed) {
        return;
      }
      const key = noteKey(target);
      const record = failures.get(key);
      if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
        // 冲突未解决：保留本地输入与冲突，不改基线版本，也不自动用旧基线重试。
        notify();
        return;
      }
      if (!targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      clearFailureFor(key);
      if (!isDirty(key)) {
        notify();
        return;
      }
      schedule(key, DEBOUNCE_MS);
      notify();
    },

    saveNow(key, target) {
      if (!baseline.has(key) && !targets.has(key) && deps.savedOf(key) === undefined && deps.draftOf(key) === null) return;
      if (status.disposed) {
        return;
      }
      const record = failures.get(key);
      if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
        // 未选择处理前不允许覆盖外部文件。
        notify();
        return;
      }
      if (target !== undefined && !targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      retries.delete(key);
      const draft = deps.draftOf(key);
      if (draft !== null && draft === baselineOf(key)) {
        clearFailureFor(key);
        notify();
        return;
      }
      if (inflight.has(key)) {
        queued.add(key);
      } else {
        void attempt(key, "auto");
      }
      notify();
    },

    retry(key) {
      if (status.disposed) {
        return;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return;
      }
      const record = failures.get(targetKey);
      if (record === undefined) {
        return;
      }
      if (
        record.kind === "external" ||
        record.kind === "missing" ||
        record.pendingAction !== null
      ) {
        // 冲突只能通过另存/重载/明确放弃处理；未选择前不用旧基线重试。
        return;
      }
      clearTimer(targetKey);
      retries.delete(targetKey);
      const draft = deps.draftOf(targetKey);
      if (draft !== null && draft === baselineOf(targetKey)) {
        clearFailureFor(targetKey);
        notify();
        return;
      }
      if (inflight.has(targetKey)) {
        queued.add(targetKey);
      } else {
        void attempt(targetKey, "auto");
      }
      notify();
    },

    dismiss(key) {
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return;
      }
      const record = failures.get(targetKey);
      if (record === undefined || record.acknowledged || record.pendingAction !== null) {
        return;
      }
      failures.set(targetKey, { ...record, acknowledged: true });
      notify();
    },

    present(key) {
      const record = failures.get(key);
      if (record === undefined) {
        return false;
      }
      const rest = [...failures.entries()].filter(([entryKey]) => entryKey !== key);
      failures.clear();
      failures.set(key, { ...record, acknowledged: false });
      for (const [entryKey, entry] of rest) {
        failures.set(entryKey, entry);
      }
      notify();
      return true;
    },

    locate(key) {
      if (!failures.has(key) && !baseline.has(key) && !targets.has(key)) {
        return false;
      }
      return deps.locateDraft?.(key) ?? false;
    },

    forget(key) {
      clearKeyState(key);
      dropPendingActions(key);
      notify();
    },

    async discard(key) {
      if (status.disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (record !== undefined && record.pendingAction !== null) {
        return false;
      }
      const tracked =
        baseline.has(targetKey) ||
        targets.has(targetKey) ||
        failures.has(targetKey) ||
        saving.has(targetKey) ||
        inflight.has(targetKey) ||
        scheduled.has(targetKey);
      if (!tracked) {
        return false;
      }
      const token = beginPendingAction(targetKey);
      if (record !== undefined) {
        failures.set(targetKey, { ...record, pendingAction: "discard", actionError: null });
        notify();
      }
      try {
        let outcome: Outcome<Note | null>;
        if (deps.reloadDisk === undefined) {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
        } else {
          try {
            outcome = await deps.reloadDisk(targetKey);
          } catch {
            outcome = { ok: false, code: 0, message: messageOf(undefined) };
          }
        }
        if (status.disposed) {
          return false;
        }
        const activeKey = pendingActions.get(token)?.key;
        if (activeKey === undefined) {
          return false;
        }
        const currentRecord = failures.get(activeKey);
        if (!outcome.ok) {
          // 读取失败不能静默清草稿/失败；保留冲突并在弹框显示 actionError。
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: outcome.message,
            });
            notify();
          }
          return false;
        }
        if (outcome.data === null) {
          // 文件已不存在：清掉副本/草稿/页签，不能从旧确认副本回填旧正文。
          const previousTarget = knownTarget(activeKey);
          if (previousTarget === undefined) {
            return false;
          }
          clearKeyState(activeKey);
          deps.applyDiscarded?.(previousTarget, null);
          notify();
          return true;
        }
        const latest = noteOf(outcome.data);
        const identity = currentRecord?.id ?? record?.id ?? "";
        if (latest === null || latest.path === "" || (identity !== "" && latest.id !== identity)) {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: messageOf(undefined),
            });
            notify();
          }
          return false;
        }
        const previousTarget = knownTarget(activeKey) ?? {
          id: latest.id,
          path: latest.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(latest);
        if (newKey !== activeKey) {
          clearKeyState(newKey);
        }
        baseline.set(newKey, latest.body);
        targets.set(newKey, targetOfNote(latest));
        deps.applyDiscarded?.(previousTarget, latest);
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },

    acceptExternal(target, body) {
      if (status.disposed) {
        return;
      }
      const key = noteKey(target);
      clearTimer(key);
      queued.delete(key);
      clearFailureFor(key);
      externalClues.delete(key);
      externalClueVersions.delete(key);
      baseline.set(key, body);
      targets.set(key, { ...target });
      notify();
    },

    retarget(target) {
      if (status.disposed) {
        return;
      }
      const key = noteKey(target);
      if (conflictKind(key) !== null) {
        // 冲突不会因为元数据响应解除，也不推进旧基线版本。
        return;
      }
      targets.set(key, { ...target });
      const record = failures.get(key);
      if (record !== undefined && (record.id !== target.id || record.path !== target.path)) {
        failures.set(key, {
          ...record,
          id: target.id,
          path: target.path,
          title: deps.titleOf(key),
        });
        notify();
      }
    },

    rename(previous, next) {
      if (status.disposed) {
        return;
      }
      const oldKey = noteKey(previous);
      const newKey = noteKey(next);
      if (oldKey === newKey) {
        if (conflictKind(newKey) === null) {
          targets.set(newKey, { ...next });
        }
        return;
      }
      let moved = false;
      const oldTimer = scheduled.get(oldKey);
      const newTimer = scheduled.get(newKey);
      const hadQueued = queued.delete(oldKey);
      const wasSaving = saving.has(oldKey) || inflight.has(oldKey) || attempts.has(oldKey);
      if (oldTimer !== undefined) {
        scheduled.delete(oldKey);
        moved = true;
      }
      // 旧键上的在途尝试立即失效；迟到回包不得写回旧键或覆盖新键。
      invalidateAttempt(oldKey);
      if (inflight.delete(oldKey)) {
        moved = true;
      }
      if (saving.delete(oldKey)) {
        moved = true;
      }
      if (hadQueued) {
        moved = true;
      }
      if (baseline.has(oldKey)) {
        baseline.set(newKey, baseline.get(oldKey)!);
        baseline.delete(oldKey);
        moved = true;
      }
      const oldFailure = failures.get(oldKey);
      if (oldFailure !== undefined) {
        failures.delete(oldKey);
        failures.set(newKey, {
          ...oldFailure,
          key: newKey,
          id: next.id,
          path: next.path,
          title: deps.titleOf(newKey),
        });
        moved = true;
      }
      // 等待回包的冲突处理动作随失败记录一起迁移到新键，异步续体按当前键收尾。
      migratePendingActions(oldKey, newKey);
      if (retries.has(oldKey)) {
        retries.set(newKey, retries.get(oldKey)!);
        retries.delete(oldKey);
        moved = true;
      }
      const oldClue = externalClues.get(oldKey);
      if (oldClue !== undefined) {
        externalClues.set(newKey, oldClue);
        externalClues.delete(oldKey);
      }
      if (externalClueVersions.has(oldKey)) {
        externalClueVersions.set(newKey, externalClueVersions.get(oldKey)!);
        externalClueVersions.delete(oldKey);
      }
      if (targets.has(oldKey)) {
        targets.delete(oldKey);
        moved = true;
      }
      if (conflictKind(newKey) === null || targets.get(newKey) === undefined) {
        targets.set(newKey, { ...next });
      }
      // 保留旧键待触发定时器（防抖或重试）的原剩余间隔；仍脏才继续按原节奏触发，否则撤掉。
      if (oldTimer !== undefined) {
        if (isDirty(newKey)) {
          if (newTimer !== undefined) {
            timers.cancel(newTimer.handle);
            scheduled.delete(newKey);
          }
          oldTimer.key = newKey;
          scheduled.set(newKey, oldTimer);
        } else {
          timers.cancel(oldTimer.handle);
        }
        moved = true;
      }
      if (wasSaving) {
        moved = true;
      }
      if (hadQueued && !status.disposed) {
        if (isDirty(newKey) && !failures.has(newKey)) {
          clearTimer(newKey);
          void attempt(newKey, "auto");
        }
      } else if (
        wasSaving &&
        oldTimer === undefined &&
        !scheduled.has(newKey) &&
        !failures.has(newKey) &&
        isDirty(newKey)
      ) {
        schedule(newKey, DEBOUNCE_MS);
      }
      if (moved) {
        notify();
      }
    },
  };
}
