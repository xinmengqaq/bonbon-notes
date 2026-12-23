import { useCallback } from "react";
import { duplicateNotes } from "../actions/index.ts";
import {
  focusLibraryRow, isUsableOutsideDeleteFocus, planDeleteFocus, restoreDeleteFocus,
} from "../focus.ts";
import { libraryOperationsFor } from "../../features/library/index.ts";
import type { SelectionItem } from "../../features/library/index.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import type { useAppState } from "./useAppState.ts";
import type { useWorkspace } from "./useWorkspace.ts";

export function useDirectoryFocus(
  state: ReturnType<typeof useAppState>,
  view: ReturnType<typeof useWorkspace>,
) {
  const {
    session, sessionRef, api, selection, autosave, setDirectoryBusy, directoryBusyRef, toast,
    reportSessionFailure,
  } = state;
  const { visibleSelectionRef } = view;

  /** 多选复制入口：只接受仅笔记多选，解析当前目标后置忙碌并直接提交一次批量请求。 */
  const requestDuplicateNotes = useCallback(
    (items: readonly SelectionItem[]): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || directoryBusyRef.current) {
        return;
      }
      const operations = libraryOperationsFor(items);
      if (!operations.actions.some((action) => action.id === "duplicate")) {
        return;
      }
      const targets: NoteTarget[] = [];
      const seen = new Set<string>();
      for (const item of items) {
        if (item.kind !== "note") {
          return;
        }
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
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const ok = await duplicateNotes(targets, {
            api: {
              duplicateItems: api.duplicateItems,
              resolveTarget: api.resolveTarget,
              cache: api.cache,
            },
            autosave,
            reportFailure: reportSessionFailure,
          });
          if (ok && sessionRef.current === session) {
            toast.show(`已复制 ${targets.length} 篇笔记`);
          }
        } finally {
          if (sessionRef.current === session) {
            directoryBusyRef.current = false;
            setDirectoryBusy(false);
          }
        }
      })();
    },
    [session, api, autosave, reportSessionFailure, toast],
  );

  /** 目录对话框关闭后回到当前选择焦点行或目录容器；打开中的弹窗/用户已移走焦点时不抢。 */
  const restoreDirectoryFocus = useCallback((): void => {
    const plan = planDeleteFocus({
      visible: visibleSelectionRef.current,
      selection: selection.get(),
    });
    restoreDeleteFocus(plan);
  }, [selection]);

  const restoreDirectoryFocusIfAllowed = useCallback((): void => {
    if (sessionRef.current !== session || api.gen() <= 0) {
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
    if (
      isUsableOutsideDeleteFocus(active, document.body, document.documentElement) &&
      !(active instanceof Element && active.closest(".library") !== null)
    ) {
      return;
    }
    restoreDirectoryFocus();
  }, [session, api, restoreDirectoryFocus]);

  const scheduleDirectoryFocus = useCallback((): void => {
    window.requestAnimationFrame(() => {
      restoreDirectoryFocusIfAllowed();
    });
  }, [restoreDirectoryFocusIfAllowed]);

  /** 移动/复制/重命名完成后把焦点放到新位置的行；等目录树刷新出目标行，重试几帧。 */
  const scheduleFocusItem = useCallback(
    (item: SelectionItem | null): void => {
      if (item === null) {
        return;
      }
      let attempts = 8;
      const attempt = (): void => {
        if (sessionRef.current !== session || api.gen() <= 0) {
          return;
        }
        const active = document.activeElement;
        if (
          isUsableOutsideDeleteFocus(active, document.body, document.documentElement) &&
          !(active instanceof Element && active.closest(".library") !== null)
        ) {
          return;
        }
        if (focusLibraryRow(item)) {
          return;
        }
        attempts -= 1;
        if (attempts > 0) {
          window.requestAnimationFrame(attempt);
        }
      };
      window.requestAnimationFrame(attempt);
    },
    [session, api],
  );

  return {
    scheduleDirectoryFocus, scheduleFocusItem, requestDuplicateNotes,
    restoreDirectoryFocusIfAllowed,
  };
}
