import { useCallback } from "react";
import {
  confirmDeleteSelection, inspectDeleteSelection, removeNote, removeNotes,
} from "../actions/index.ts";
import { isUsableOutsideDeleteFocus, planDeleteFocus, restoreDeleteFocus } from "../focus.ts";
import { leaveEditor } from "../../features/editor/index.ts";
import { mergeDeleteSelection, selectionSignature } from "../../features/library/index.ts";
import type { SelectionItem } from "../../features/library/index.ts";
import type { Failed } from "../../shared/call.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import type { useAppState } from "./useAppState.ts";
import type { useWorkspace } from "./useWorkspace.ts";

export function useDeleteFlow(
  state: ReturnType<typeof useAppState>,
  view: ReturnType<typeof useWorkspace>,
) {
  const {
    session, sessionRef, api, library, selection, editor, image, workspace, autosave, deleting,
    setDeleting, deletingNotes, setDeletingNotes, folderDelete, setFolderDelete,
    setDirectoryBusy, directoryBusyRef, deleteFocusRef, deleteConfirmPendingRef,
    deleteFocusFrameRef, deleteBlockingOwnedRef, reportSessionFailure,
  } = state;
  const { visibleSelectionItems, prepareBody } = view;

  const captureDeleteFocus = (
    single: NoteTarget | null,
    batch: readonly NoteTarget[] | null,
  ): void => {
    const plan = planDeleteFocus({
      singleTarget: single === null ? null : { id: single.id, path: single.path },
      visible: visibleSelectionItems,
      selection: selection.get(),
      ...(batch === null
        ? {}
        : { targets: batch.map((target) => ({ id: target.id, path: target.path })) }),
    });
    deleteFocusRef.current = {
      plan,
      session,
      confirmClosed: false,
      needsBlocking: false,
      blockingClosed: false,
    };
  };
  /** 对话框真正卸载且删除结束后的归位尝试；会话已切换、仍有浮层或用户已移走焦点时不动。 */
  const attemptDeleteFocus = (): void => {
    const entry = deleteFocusRef.current;
    if (entry === null) {
      return;
    }
    if (sessionRef.current !== entry.session || entry.session.api.gen() <= 0) {
      deleteFocusRef.current = null;
      return;
    }
    if (!entry.confirmClosed || deleteConfirmPendingRef.current) {
      return;
    }
    if (entry.needsBlocking && !entry.blockingClosed) {
      return;
    }
    if (
      document.querySelector(
        '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]',
      ) !== null
    ) {
      return;
    }
    const active = document.activeElement;
    if (isUsableOutsideDeleteFocus(active, document.body, document.documentElement)) {
      deleteFocusRef.current = null;
      return;
    }
    deleteFocusRef.current = null;
    restoreDeleteFocus(entry.plan);
  };
  const scheduleDeleteFocusAttempt = (): void => {
    if (deleteFocusFrameRef.current !== null) {
      return;
    }
    deleteFocusFrameRef.current = window.requestAnimationFrame(() => {
      deleteFocusFrameRef.current = null;
      attemptDeleteFocus();
    });
  };
  /** ConfirmDialog 退场并真正卸载后回报；确认框与 2008 阻塞框都收完才归位。 */
  const handleDeleteDialogClosed = (kind: "confirm" | "blocking"): void => {
    const entry = deleteFocusRef.current;
    if (entry === null) {
      return;
    }
    if (kind === "blocking") {
      if (!entry.needsBlocking) {
        return;
      }
      entry.blockingClosed = true;
    } else {
      entry.confirmClosed = true;
    }
    scheduleDeleteFocusAttempt();
  };
  /** 删除流程里的失败反馈：2008 会打开阻塞框，交给删除焦点计划等到它关闭后再归位。 */
  const reportDeleteFailure = (title: string, failure: Failed): void => {
    const isBlocking = failure.code === 2008 && sessionRef.current === session;
    const entry = isBlocking ? deleteFocusRef.current : null;
    if (isBlocking && entry !== null && entry.session === session) {
      entry.needsBlocking = true;
      entry.blockingClosed = false;
    }
    reportSessionFailure(title, failure);
    if (isBlocking && entry !== null && entry.session === session) {
      // reportSessionFailure 内部按普通阻塞提示清过标记，这里再认领这次 2008 的关闭回焦。
      deleteBlockingOwnedRef.current = true;
    }
  };
  /** 删除 2008 阻塞框关闭时接管 Radix 回焦；其他阻塞提示仍走默认行为。 */
  const handleBlockingDialogReturnFocus = (): boolean => deleteBlockingOwnedRef.current;


  /**
   * 删除入口：仅笔记选择沿用现有单篇/批量确认；含文件夹的选择先归并父子、检查文件夹三类数量与指纹，
   * 再打开确认框。检查期间目录置忙碌，结果回来时核对会话与选择未变；取消不提交任何写请求。
   */
  const requestDeleteSelection = useCallback(
    (items: readonly SelectionItem[]): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      if (items.length === 0) {
        return;
      }
      const merged = mergeDeleteSelection(items);
      if (merged.folders.length === 0) {
        const targets: NoteTarget[] = [];
        const seen = new Set<string>();
        for (const item of merged.notes) {
          const key = noteKey(item);
          if (seen.has(key)) {
            continue;
          }
          const note = api.cache.getTarget({ id: item.id, path: item.path });
          if (note === undefined) {
            continue;
          }
          seen.add(key);
          targets.push(targetOfNote(note));
        }
        if (targets.length === 0) {
          return;
        }
        if (targets.length === 1) {
          setDeleting(targets[0]!);
          return;
        }
        setDeletingNotes(targets);
        return;
      }
      const signature = selectionSignature(selection.get());
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const inspected = await inspectDeleteSelection(items, {
            api: { inspectFolder: api.inspectFolder, cache: api.cache },
          });
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          if (!inspected.ok) {
            reportSessionFailure(inspected.title, inspected.failure);
            return;
          }
          if (selectionSignature(selection.get()) !== signature) {
            return;
          }
          setFolderDelete({
            signature,
            plan: inspected.plan,
            changed: false,
          });
        } finally {
          if (sessionRef.current === session) {
            directoryBusyRef.current = false;
            setDirectoryBusy(false);
          }
        }
      })();
    },
    [session, api, selection, reportSessionFailure],
  );

  async function confirmDelete(): Promise<void> {
    const target = deleting;
    if (target === null) {
      return;
    }
    captureDeleteFocus(target, null);
    setDeleting(null);
    deleteConfirmPendingRef.current = true;
    try {
      await removeNote(target, {
        api,
        autosave,
        editor,
        image,
        workspace,
        leaveEditor,
        prepareBody,
        reportFailure: reportDeleteFailure,
      });
    } finally {
      deleteConfirmPendingRef.current = false;
      scheduleDeleteFocusAttempt();
    }
  }

  async function confirmDeleteNotes(): Promise<void> {
    const targets = deletingNotes;
    if (targets === null || directoryBusyRef.current) {
      return;
    }
    captureDeleteFocus(null, targets);
    setDeletingNotes(null);
    directoryBusyRef.current = true;
    deleteConfirmPendingRef.current = true;
    setDirectoryBusy(true);
    try {
      const ok = await removeNotes(targets, {
        api,
        autosave,
        editor,
        image,
        workspace,
        leaveEditor,
        prepareBody,
        reportFailure: reportDeleteFailure,
      });
      // 成功才清空选择；失败（2007/2008/2004 等）保留选择让用户直接重试。
      if (ok && sessionRef.current === session) {
        selection.clear();
      }
    } finally {
      directoryBusyRef.current = false;
      deleteConfirmPendingRef.current = false;
      setDirectoryBusy(false);
      scheduleDeleteFocusAttempt();
    }
  }

  async function confirmFolderDelete(): Promise<void> {
    const prompt = folderDelete;
    if (prompt === null || directoryBusyRef.current) {
      return;
    }
    if (sessionRef.current !== session || api.gen() <= 0) {
      return;
    }
    if (selectionSignature(selection.get()) !== prompt.signature) {
      captureDeleteFocus(null, null);
      setFolderDelete(null);
      return;
    }
    captureDeleteFocus(null, null);
    setFolderDelete(null);
    directoryBusyRef.current = true;
    deleteConfirmPendingRef.current = true;
    setDirectoryBusy(true);
    try {
      const outcome = await confirmDeleteSelection(prompt.plan, {
        api: {
          deleteItems: api.deleteItems,
          resolveTarget: api.resolveTarget,
          cache: api.cache,
        },
        autosave,
        editor,
        image,
        workspace,
        leaveEditor,
        prepareBody,
        reportFailure: reportDeleteFailure,
        inspect: { inspectFolder: api.inspectFolder, cache: api.cache },
        isStillCurrent: () =>
          sessionRef.current === session &&
          api.gen() > 0 &&
          selectionSignature(selection.get()) === prompt.signature,
      });
      if (sessionRef.current !== session || api.gen() <= 0) {
        return;
      }
      if (outcome.kind === "deleted") {
        const deletedFolders = outcome.deleted
          .filter((item) => item.kind === "folder")
          .map((item) => item.path);
        if (deletedFolders.length > 0) {
          library.forgetFolders(deletedFolders);
          void library.refreshFolders();
        }
        selection.clear();
        return;
      }
      if (outcome.kind === "failed") {
        reportDeleteFailure(outcome.title, outcome.failure);
        return;
      }
      if (outcome.kind === "changed") {
        setFolderDelete({
          signature: prompt.signature,
          plan: outcome.plan,
          changed: true,
        });
        return;
      }
      // 选择或会话在重新取数期间已变化：停在原处，不弹旧范围也不抢焦点。
      deleteFocusRef.current = null;
    } finally {
      if (sessionRef.current === session) {
        directoryBusyRef.current = false;
        deleteConfirmPendingRef.current = false;
        setDirectoryBusy(false);
        scheduleDeleteFocusAttempt();
      }
    }
  }

  function cancelFolderDelete(): void {
    if (directoryBusyRef.current || folderDelete === null) {
      return;
    }
    captureDeleteFocus(null, null);
    setFolderDelete(null);
  }

  return {
    requestDeleteSelection, captureDeleteFocus, handleDeleteDialogClosed,
    handleBlockingDialogReturnFocus, confirmDelete, confirmDeleteNotes, confirmFolderDelete,
    cancelFolderDelete,
  };
}
