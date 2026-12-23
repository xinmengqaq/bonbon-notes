import { useCallback } from "react";
import { renameFolderInline } from "../actions/index.ts";
import { migrateTargetPath, remapOpenDraftImages } from "../events.ts";
import {
  folderNameOf, folderPathLabel, folderSelectionItem, renameFolderFieldOf,
  renameFolderUnchanged,
} from "../../features/library/index.ts";
import type { useAppState } from "./useAppState.ts";
import type { useDirectoryFocus } from "./useDirectoryFocus.ts";

export function useFolderRename(
  state: ReturnType<typeof useAppState>,
  focus: ReturnType<typeof useDirectoryFocus>,
) {
  const {
    session, sessionRef, api, library, selection, editor, image, workspace, autosave,
    folderRenameRef, setDirectoryBusy, directoryBusyRef, reportSessionFailure, setRenameState,
  } = state;
  const { scheduleFocusItem } = focus;

  /** 菜单「重命名」或 F2：单个文件夹进入行内编辑，名称规则交后端校验。 */
  const startFolderRename = useCallback(
    (path: string): void => {
      if (
        sessionRef.current !== session ||
        api.gen() <= 0 ||
        directoryBusyRef.current ||
        path === ""
      ) {
        return;
      }
      const current = folderRenameRef.current;
      if (current?.pending === true) {
        return;
      }
      selection.select([folderSelectionItem(path)]);
      setRenameState(() => ({
        path,
        name: folderNameOf(path),
        pending: false,
        error: null,
        invalid: false,
      }));
    },
    [session, api, selection, setRenameState],
  );

  const changeFolderRename = useCallback(
    (path: string, name: string): void => {
      setRenameState((current) =>
        current === null || current.path !== path || current.pending
          ? current
          : { ...current, name, error: null, invalid: false },
      );
    },
    [setRenameState],
  );

  const cancelFolderRename = useCallback(
    (path: string, reason: "escape" | "blur"): void => {
      const current = folderRenameRef.current;
      if (current === null || current.path !== path || current.pending) {
        return;
      }
      setRenameState(() => null);
      if (reason === "escape") {
        scheduleFocusItem(folderSelectionItem(path));
      }
    },
    [setRenameState, scheduleFocusItem],
  );

  /** 行内重命名提交：先等夹内笔记保存，再取指纹并调用 RenameFolder；错误保留输入在字段处显示。 */
  const submitFolderRename = useCallback(
    (path: string): void => {
      const current = folderRenameRef.current;
      if (
        current === null ||
        current.path !== path ||
        current.pending ||
        sessionRef.current !== session ||
        api.gen() <= 0 ||
        directoryBusyRef.current
      ) {
        return;
      }
      if (renameFolderUnchanged(current.path, current.name)) {
        setRenameState(() => null);
        scheduleFocusItem(folderSelectionItem(current.path));
        return;
      }
      const name = current.name;
      setRenameState((state) =>
        state === null || state.path !== path
          ? state
          : { ...state, pending: true, error: null, invalid: false },
      );
      directoryBusyRef.current = true;
      setDirectoryBusy(true);
      void (async () => {
        try {
          const outcome = await renameFolderInline(path, name, {
            api: {
              inspectFolder: api.inspectFolder,
              renameFolder: api.renameFolder,
              resolveTarget: api.resolveTarget,
              cache: api.cache,
            },
            autosave,
            migrateNote: (previous, next) =>
              migrateTargetPath(previous, next, { workspace, editor, autosave, image }),
            isStillCurrent: () => sessionRef.current === session && api.gen() > 0,
          });
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          if (outcome.kind === "stale") {
            return;
          }
          if (outcome.kind === "flush-failed") {
            const note = api.cache.getTarget({
              id: outcome.resolved.id,
              path: outcome.resolved.path,
            });
            const title =
              note === undefined || note.title.trim() === "" ? "没有标题" : note.title.trim();
            const message = `《${title}》：${outcome.message}`;
            setRenameState((state) =>
              state === null || state.path !== path
                ? state
                : { ...state, pending: false, error: message, invalid: false },
            );
            if (outcome.code === 2008) {
              reportSessionFailure(`没能重命名「${folderPathLabel(path)}」`, {
                ok: false,
                code: outcome.code,
                message,
              });
            }
            return;
          }
          if (outcome.kind === "failed") {
            const invalid = renameFolderFieldOf(outcome.code) === "name";
            setRenameState((state) =>
              state === null || state.path !== path
                ? state
                : { ...state, pending: false, error: outcome.message, invalid },
            );
            if (outcome.code === 2008) {
              reportSessionFailure(`没能重命名「${folderPathLabel(path)}」`, {
                ok: false,
                code: outcome.code,
                message: outcome.message,
              });
            }
            return;
          }
          if (outcome.kind === "noop") {
            setRenameState((state) => (state === null || state.path !== path ? state : null));
            scheduleFocusItem(folderSelectionItem(outcome.path));
            return;
          }
          setRenameState((state) => (state === null || state.path !== path ? state : null));
          remapOpenDraftImages([{ from: outcome.oldPath, to: outcome.newPath }], {
            workspace,
            editor,
          });
          library.forgetFolders([outcome.oldPath]);
          await library.refreshFolders();
          if (sessionRef.current !== session || api.gen() <= 0) {
            return;
          }
          library.reveal(outcome.newPath);
          selection.select([folderSelectionItem(outcome.newPath)]);
          scheduleFocusItem(folderSelectionItem(outcome.newPath));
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
      autosave,
      workspace,
      editor,
      image,
      library,
      setRenameState,
      scheduleFocusItem,
      reportSessionFailure,
    ],
  );

  return {
    startFolderRename, changeFolderRename, cancelFolderRename, submitFolderRename,
  };
}
