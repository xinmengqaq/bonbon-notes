import { useCallback } from "react";
import { flushSync } from "react-dom";
import {
  applyCopySuccess, applyMoveSuccess, precheckTransfer, submitTransfer,
} from "../actions/index.ts";
import type { TransferSubmitOutcome } from "../actions/index.ts";
import { migrateTargetPath, remapOpenDraftImages } from "../events.ts";
import {
  alreadyAtDestinationMessage, clipboardAvailable, clipboardSettledCut, selectionSignature,
  transferDoneMessage, transferFailureTitle,
} from "../../features/library/index.ts";
import type { SelectionItem, TransferOp } from "../../features/library/index.ts";
import { copyItemsMessageOf, moveItemsMessageOf } from "../../shared/errors.ts";
import type { useAppState } from "./useAppState.ts";
import type { useWorkspace } from "./useWorkspace.ts";
import type { useDirectoryFocus } from "./useDirectoryFocus.ts";

export function useTransferFlow(
  state: ReturnType<typeof useAppState>,
  view: ReturnType<typeof useWorkspace>,
  focus: ReturnType<typeof useDirectoryFocus>,
) {
  const {
    session, sessionRef, api, library, selection, clipboard, search, tagFilter, folderPicker,
    editor, image, workspace, autosave, folderRenameRef, transferPrompt, setTransferPrompt,
    pickerSignatureRef, setDirectoryBusy, directoryBusyRef, toast, reportSessionFailure,
    setRenameState,
  } = state;
  const { setShowOutline } = view;
  const { scheduleDirectoryFocus, scheduleFocusItem } = focus;

  /** 移动/复制提交成功后的迁移、定位与结果 Toast；拖拽无感执行时 false 只更新状态与定位。 */
  const applyTransferSuccess = useCallback(
    async (
      outcome: Extract<TransferSubmitOutcome, { kind: "moved" | "copied" }>,
      notify: boolean,
    ): Promise<void> => {
      const summary =
        outcome.kind === "moved"
          ? applyMoveSuccess(outcome.data, outcome.plan, {
              migrateNote: (previous, next) =>
                migrateTargetPath(previous, next, {
                  workspace,
                  editor,
                  autosave,
                  image,
                }),
              forgetFolders: (paths) => library.forgetFolders(paths),
            })
          : applyCopySuccess(outcome.data, outcome.plan);
      if (outcome.kind === "moved") {
        remapOpenDraftImages(
          outcome.data.moved
            .filter(
              (item) =>
                item.kind === "folder" && item.noop !== true && item.from !== item.to,
            )
            .map((item) => ({ from: item.from, to: item.to })),
          { workspace, editor },
        );
      }
      if (summary.hasFolderChange) {
        await library.refreshFolders();
        if (sessionRef.current !== session || api.gen() <= 0) {
          return;
        }
      }
      // 先清掉筛选与章节侧栏，让树里的新位置能显示与展开；flushSync 确保清选择的 effect 先落完。
      flushSync(() => {
        search.set("");
        tagFilter.set(null);
        setShowOutline(false);
      });
      if (summary.revealPath !== "") {
        library.reveal(summary.revealPath);
      }
      selection.select(summary.selection);
      if (notify) {
        toast.show(
          transferDoneMessage(outcome.plan.op, summary.selection.length, outcome.plan.dest),
        );
      }
      if (summary.focus !== null) {
        scheduleFocusItem(summary.focus);
      } else {
        scheduleDirectoryFocus();
      }
    },
    [
      session,
      api,
      workspace,
      editor,
      autosave,
      image,
      library,
      search,
      tagFilter,
      selection,
      toast,
      scheduleDirectoryFocus,
      scheduleFocusItem,
    ],
  );

  /** 拖拽投放：像 Windows 一样直接执行移动/复制，不弹确认框和结果 Toast；失败走统一反馈。 */
  const requestDropTransfer = useCallback(
    (op: TransferOp, dest: string, items: readonly SelectionItem[]): void => {
      if (
        sessionRef.current !== session ||
        api.gen() <= 0 ||
        directoryBusyRef.current ||
        items.length === 0 ||
        library.get().status !== "ready"
      ) {
        return;
      }
      if (folderRenameRef.current?.pending === true) {
        return;
      }
      if (folderRenameRef.current !== null) {
        setRenameState(() => null);
      }
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const stillCurrent = (): boolean =>
            sessionRef.current === session && api.gen() > 0;
          const precheck = await precheckTransfer(op, dest, items, `drag:${op}:${dest}`, {
            api: { precheckItems: api.precheckItems, cache: api.cache },
            isStillCurrent: stillCurrent,
          });
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          if (precheck.kind === "stale") {
            scheduleDirectoryFocus();
            return;
          }
          if (precheck.kind === "failed") {
            reportSessionFailure(precheck.title, precheck.failure);
            scheduleDirectoryFocus();
            return;
          }
          if (precheck.kind === "noop") {
            scheduleDirectoryFocus();
            return;
          }
          const outcome = await submitTransfer(precheck.plan, {
            api: {
              precheckItems: api.precheckItems,
              moveItems: api.moveItems,
              copyItems: api.copyItems,
              resolveTarget: api.resolveTarget,
              cache: api.cache,
            },
            autosave,
            isStillCurrent: stillCurrent,
            replanChanged: false,
          });
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          if (outcome.kind === "stale") {
            scheduleDirectoryFocus();
            return;
          }
          if (outcome.kind === "flush-failed") {
            const note = api.cache.getTarget({
              id: outcome.resolved.id,
              path: outcome.resolved.path,
            });
            const title =
              note === undefined || note.title.trim() === "" ? "没有标题" : note.title.trim();
            reportSessionFailure(`没能${op === "move" ? "移动" : "复制"}《${title}》`, {
              ok: false,
              code: outcome.code,
              message: outcome.message,
            });
            if (outcome.code !== 2008) {
              scheduleDirectoryFocus();
            }
            return;
          }
          if (outcome.kind === "failed") {
            reportSessionFailure(outcome.title, outcome.failure);
            if (outcome.failure.code !== 2008) {
              scheduleDirectoryFocus();
            }
            return;
          }
          if (outcome.kind === "changed") {
            // replanChanged:false 下不应进入；按 2004 失败兜底，不弹再次确认框。
            reportSessionFailure(transferFailureTitle(op, precheck.plan.precheck.items), {
              ok: false,
              code: 2004,
              message:
                op === "move" ? moveItemsMessageOf(2004) : copyItemsMessageOf(2004),
            });
            scheduleDirectoryFocus();
            return;
          }
          if (outcome.kind === "moved") {
            clipboard.forgetCut(api.gen(), precheck.plan.selection);
          }
          await applyTransferSuccess(outcome, false);
        } finally {
          if (sessionRef.current === session) {
            directoryBusyRef.current = false;
            setDirectoryBusy(false);
          }
        }
      })();
    },
    [
      session,
      api,
      library,
      autosave,
      clipboard,
      reportSessionFailure,
      scheduleDirectoryFocus,
      setRenameState,
      applyTransferSuccess,
    ],
  );

  /** 菜单「移动到…/复制到…」打开目录选择窗口；捕获选择签名供预检前核对。 */
  const requestTransfer = useCallback(
    (op: TransferOp, items: readonly SelectionItem[]): void => {
      if (
        sessionRef.current !== session ||
        api.gen() <= 0 ||
        directoryBusyRef.current ||
        items.length === 0 ||
        library.get().status !== "ready"
      ) {
        return;
      }
      if (folderRenameRef.current?.pending === true) {
        return;
      }
      if (folderRenameRef.current !== null) {
        setRenameState(() => null);
      }
      pickerSignatureRef.current = selectionSignature(selection.get());
      folderPicker.open(op, items, library.treeState().folders);
    },
    [session, api, library, folderPicker, selection, setRenameState],
  );

  /** 目录选择窗口确认：先关闭窗口并只读预检，按实际冲突/引用与影响进入确认框。 */
  const handlePickerConfirm = useCallback(
    (dest: string): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      const picker = folderPicker.get();
      if (!picker.open || picker.op === null || picker.creating !== null) {
        return;
      }
      const op = picker.op;
      const items = [...picker.items];
      const signature = pickerSignatureRef.current;
      folderPicker.close();
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const outcome = await precheckTransfer(op, dest, items, signature, {
            api: { precheckItems: api.precheckItems, cache: api.cache },
            isStillCurrent: () =>
              sessionRef.current === session &&
              api.gen() > 0 &&
              selectionSignature(selection.get()) === signature,
          });
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          if (outcome.kind === "stale") {
            scheduleDirectoryFocus();
            return;
          }
          if (outcome.kind === "failed") {
            reportSessionFailure(outcome.title, outcome.failure);
            scheduleDirectoryFocus();
            return;
          }
          if (outcome.kind === "noop") {
            toast.show(alreadyAtDestinationMessage(outcome.dest));
            scheduleDirectoryFocus();
            return;
          }
          setTransferPrompt({
            plan: outcome.plan,
            changed: false,
            origin: { kind: "selection", signature },
          });
        } finally {
          if (sessionRef.current === session) {
            directoryBusyRef.current = false;
            setDirectoryBusy(false);
          }
        }
      })();
    },
    [
      session,
      api,
      selection,
      folderPicker,
      reportSessionFailure,
      scheduleDirectoryFocus,
      toast,
    ],
  );

  /** 确认后逐篇等待受影响的已打开笔记保存再一次提交；2004 且涉及文件夹时重新预检再确认。 */
  const confirmTransfer = useCallback((): void => {
    const prompt = transferPrompt;
    if (prompt === null || directoryBusyRef.current) {
      return;
    }
    if (sessionRef.current !== session || api.gen() <= 0) {
      return;
    }
    const origin = prompt.origin;
    const isCurrent = (): boolean => {
      if (sessionRef.current !== session || api.gen() <= 0) {
        return false;
      }
      if (origin.kind === "selection") {
        return selectionSignature(selection.get()) === origin.signature;
      }
      const current = clipboard.get();
      return current.revision === origin.revision && clipboardAvailable(current, api.gen());
    };
    if (!isCurrent()) {
      setTransferPrompt(null);
      scheduleDirectoryFocus();
      return;
    }
    setTransferPrompt(null);
    const op = prompt.plan.op;
    directoryBusyRef.current = true;
    setDirectoryBusy(true);
    void (async () => {
      try {
        const outcome = await submitTransfer(prompt.plan, {
          api: {
            precheckItems: api.precheckItems,
            moveItems: api.moveItems,
            copyItems: api.copyItems,
            resolveTarget: api.resolveTarget,
            cache: api.cache,
          },
          autosave,
          isStillCurrent: isCurrent,
        });
        if (sessionRef.current !== session || api.gen() <= 0) {
          return;
        }
        if (outcome.kind === "stale") {
          scheduleDirectoryFocus();
          return;
        }
        if (outcome.kind === "flush-failed") {
          const note = api.cache.getTarget({
            id: outcome.resolved.id,
            path: outcome.resolved.path,
          });
          const title =
            note === undefined || note.title.trim() === "" ? "没有标题" : note.title.trim();
          reportSessionFailure(`没能${op === "move" ? "移动" : "复制"}《${title}》`, {
            ok: false,
            code: outcome.code,
            message: outcome.message,
          });
          if (outcome.code !== 2008) {
            scheduleDirectoryFocus();
          }
          return;
        }
        if (outcome.kind === "failed") {
          reportSessionFailure(outcome.title, outcome.failure);
          if (outcome.failure.code !== 2008) {
            scheduleDirectoryFocus();
          }
          return;
        }
        if (outcome.kind === "changed") {
          setTransferPrompt({
            plan: outcome.plan,
            changed: true,
            origin,
          });
          return;
        }
        // 剪切粘贴成功后仅在代际与修订号仍未变时清空剪贴板；复制粘贴不动剪贴板。
        if (
          outcome.kind === "moved" &&
          origin.kind === "clipboard" &&
          clipboardSettledCut(clipboard.get(), api.gen(), origin.revision)
        ) {
          clipboard.clear();
        }
        await applyTransferSuccess(outcome, true);
      } finally {
        if (sessionRef.current === session) {
          directoryBusyRef.current = false;
          setDirectoryBusy(false);
        }
      }
    })();
  }, [
    transferPrompt,
    session,
    api,
    selection,
    clipboard,
    autosave,
    reportSessionFailure,
    scheduleDirectoryFocus,
    applyTransferSuccess,
  ]);

  const cancelTransferPrompt = useCallback((): void => {
    if (directoryBusyRef.current) {
      return;
    }
    setTransferPrompt(null);
  }, []);

  return {
    requestDropTransfer, requestTransfer, handlePickerConfirm, confirmTransfer,
    cancelTransferPrompt,
  };
}
