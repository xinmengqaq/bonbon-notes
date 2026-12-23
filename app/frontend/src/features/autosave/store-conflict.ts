import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { noteOf } from "../../shared/note.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { Note } from "../../shared/types.ts";
import type { AutosaveStore } from "./store.ts";
import type { SaveSession } from "./store-session.ts";
import { DEBOUNCE_MS } from "./store-session.ts";

export function createConflictActions(session: SaveSession): Pick<AutosaveStore,
  "saveAs" | "reload"
> {
  const {
    status, deps, baseline, targets, failures, pendingActions, notify, isDirty, schedule,
    beginPendingAction, clearKeyState, knownTarget, currentFailure,
  } = session;

  return {
    async saveAs(key) {
      if (status.disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (
        record === undefined ||
        (record.kind !== "external" && record.kind !== "missing") ||
        record.pendingAction !== null
      ) {
        return false;
      }
      const body = deps.draftOf(targetKey);
      if (body === null) {
        const blocked = deps.blockedFailureOf?.(targetKey) ?? null;
        const reason = blocked?.message ?? deps.blockedReasonOf?.(targetKey) ?? null;
        failures.set(targetKey, {
          ...record,
          actionError: reason ?? "还有图片没上传完，稍后再试",
        });
        notify();
        return false;
      }
      if (deps.createCopy === undefined) {
        failures.set(targetKey, { ...record, actionError: messageOf(undefined) });
        notify();
        return false;
      }
      const token = beginPendingAction(targetKey);
      failures.set(targetKey, { ...record, pendingAction: "saveAs", actionError: null });
      notify();
      try {
        let outcome: Outcome<Note>;
        try {
          outcome = await deps.createCopy(targetKey, body);
        } catch {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
        }
        if (status.disposed) {
          return false;
        }
        const activeKey = pendingActions.get(token)?.key;
        if (activeKey === undefined) {
          return false;
        }
        const currentRecord = failures.get(activeKey);
        const created = outcome.ok ? noteOf(outcome.data) : null;
        if (!outcome.ok || created === null || created.id === "" || created.path === "") {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: outcome.ok ? messageOf(undefined) : outcome.message,
            });
            notify();
          }
          return false;
        }
        const previousTarget = knownTarget(activeKey) ?? {
          id: currentRecord?.id ?? record.id,
          path: currentRecord?.path ?? record.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(created);
        clearKeyState(newKey);
        baseline.set(newKey, body);
        targets.set(newKey, targetOfNote(created));
        deps.migrateSavedAs?.(previousTarget, created);
        if (isDirty(newKey)) {
          // 另存请求期间又有输入：新笔记继续保存最新草稿，不把新输入丢掉。
          schedule(newKey, DEBOUNCE_MS);
        }
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },

    async reload(key) {
      if (status.disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (record === undefined || record.kind !== "external" || record.pendingAction !== null) {
        return false;
      }
      if (deps.reloadDisk === undefined) {
        failures.set(targetKey, { ...record, actionError: messageOf(undefined) });
        notify();
        return false;
      }
      const token = beginPendingAction(targetKey);
      failures.set(targetKey, { ...record, pendingAction: "reload", actionError: null });
      notify();
      try {
        let outcome: Outcome<Note | null>;
        try {
          outcome = await deps.reloadDisk(targetKey);
        } catch {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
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
        const latest = outcome.data;
        const latestNote = latest === null ? null : noteOf(latest);
        if (latest === null) {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              kind: "missing",
              code: 1001,
              message: messageOf(1001),
              disk: null,
              pendingAction: null,
              actionError: null,
            });
            notify();
          }
          return false;
        }
        const identity = currentRecord?.id ?? record.id;
        if (latestNote === null || latestNote.id !== identity || latestNote.path === "") {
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
          id: record.id,
          path: record.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(latestNote);
        if (newKey !== activeKey) {
          clearKeyState(newKey);
        }
        baseline.set(newKey, latestNote.body);
        targets.set(newKey, targetOfNote(latestNote));
        deps.applyReloaded?.(previousTarget, latestNote);
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },
  };
}
