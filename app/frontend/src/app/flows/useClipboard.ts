import { useCallback } from "react";
import { precheckTransfer } from "../actions/index.ts";
import {
  alreadyAtDestinationMessage, clipboardAvailable, clipboardCutAvailable,
} from "../../features/library/index.ts";
import type { SelectionItem, TransferOp } from "../../features/library/index.ts";
import type { useAppState } from "./useAppState.ts";
import type { useDirectoryFocus } from "./useDirectoryFocus.ts";
import type { TransferPromptOrigin } from "./useAppState.ts";

export function useClipboard(
  state: ReturnType<typeof useAppState>,
  focus: ReturnType<typeof useDirectoryFocus>,
) {
  const {
    session, sessionRef, api, clipboard, setTransferPrompt, setDirectoryBusy, directoryBusyRef,
    toast, reportSessionFailure,
  } = state;
  const { scheduleDirectoryFocus } = focus;

  /** 复制到会话剪贴板：不写盘、不创建副本；父子选择归并后按实际数量给一次性提示。 */
  const copySelectionToClipboard = useCallback(
    (items: readonly SelectionItem[]): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      const count = clipboard.copy(api.gen(), items);
      if (count > 0) {
        toast.show(count === 1 ? "已复制到剪贴板" : `已复制 ${count} 项到剪贴板`);
      }
    },
    [session, api, clipboard, toast],
  );

  /** 剪切到会话剪贴板：不写盘，目标行立即以降透明度显示待移动；不加 Toast/提示条。 */
  const cutSelectionToClipboard = useCallback(
    (items: readonly SelectionItem[]): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      clipboard.cut(api.gen(), items);
    },
    [session, api, clipboard],
  );

  /** Esc 取消剪切：只清剪贴板里的待移动内容，保留选择供继续操作；没有剪切时返回 false。 */
  const cancelCut = useCallback((): boolean => {
    if (sessionRef.current !== session || api.gen() <= 0) {
      return false;
    }
    const current = clipboard.get();
    if (!clipboardCutAvailable(current, api.gen())) {
      return false;
    }
    clipboard.clear();
    return true;
  }, [session, api, clipboard]);

  /** 菜单/快捷键粘贴：剪贴板为复制时走复制，剪切时走移动；复用预检、确认与逐篇保存提交链路。 */
  const requestPaste = useCallback(
    (dest: string): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      const clip = clipboard.get();
      if (!clipboardAvailable(clip, api.gen())) {
        return;
      }
      const items = [...clip.items];
      const revision = clip.revision;
      const op: TransferOp = clip.op === "cut" ? "move" : "copy";
      const signature = `clipboard:${clip.gen}:${clip.revision}`;
      const origin: TransferPromptOrigin = { kind: "clipboard", revision };
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const stillCurrent = (): boolean => {
            if (sessionRef.current !== session || api.gen() <= 0) {
              return false;
            }
            const current = clipboard.get();
            return (
              current.revision === revision &&
              clipboardAvailable(current, api.gen())
            );
          };
          const outcome = await precheckTransfer(op, dest, items, signature, {
            api: { precheckItems: api.precheckItems, cache: api.cache },
            isStillCurrent: stillCurrent,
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
            // 剪切后粘贴回原位置：不提交、不清空剪贴板，只提示已在目标位置。
            if (op === "move") {
              toast.show(alreadyAtDestinationMessage(outcome.dest));
            }
            scheduleDirectoryFocus();
            return;
          }
          setTransferPrompt({ plan: outcome.plan, changed: false, origin });
        } finally {
          if (sessionRef.current === session) {
            directoryBusyRef.current = false;
            setDirectoryBusy(false);
          }
        }
      })();
    },
    [session, api, clipboard, reportSessionFailure, scheduleDirectoryFocus, toast],
  );

  return {
    copySelectionToClipboard, cutSelectionToClipboard, cancelCut, requestPaste,
  };
}
