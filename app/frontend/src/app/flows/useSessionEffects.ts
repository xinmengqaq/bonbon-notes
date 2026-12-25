import { useEffect, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { startExternalChanges } from "../events.ts";
import { refreshDisplayedMedia, startImageCleanup } from "../images.ts";
import {
  changeWorkspace as runChangeWorkspace, createSession,
  unbindWorkspace as runUnbindWorkspace,
} from "../session.ts";
import { installLibraryShortcuts, installSaveShortcut } from "../shortcuts.ts";
import { installCloseAsk, installFlush } from "../../features/autosave/index.ts";
import { focusEditorArea, leaveEditor } from "../../features/editor/index.ts";
import { STARTUP_CHECK_DELAY_MS } from "../../features/settings/index.ts";
import type { Project } from "../../shared/types.ts";
import { messageOf } from "../../shared/errors.ts";
import { targetOfNote } from "../../shared/target.ts";
import type { useAppState } from "./useAppState.ts";
import type { useWorkspace } from "./useWorkspace.ts";
import type { useDeleteFlow } from "./useDeleteFlow.ts";
import type { useDirectoryFocus } from "./useDirectoryFocus.ts";
import type { useClipboard } from "./useClipboard.ts";
import type { useFolderRename } from "./useFolderRename.ts";

export function useSessionEffects(
  state: ReturnType<typeof useAppState>,
  view: ReturnType<typeof useWorkspace>,
  deletion: ReturnType<typeof useDeleteFlow>,
  focus: ReturnType<typeof useDirectoryFocus>,
  clip: ReturnType<typeof useClipboard>,
  rename: ReturnType<typeof useFolderRename>,
) {
  const {
    control, boot, setSession, sessionRef, settings, api, library, selection, editor, image,
    workspace, autosave, directoryBusyRef, focusEditorKey, setFocusEditorKey,
    setMediaRetryPath,
  } = state;
  const {
    noteActions, screen, space, openCreateFromSelection, openFolderFromSelection,
    refreshFoldersIfReady, activeKey, visibleSelectionRef, libraryMenuOpener, rootGen,
    prepareBody, openNote,
  } = view;
  const { requestDeleteSelection } = deletion;
  const { requestDuplicateNotes } = focus;
  const {
    copySelectionToClipboard, cutSelectionToClipboard, cancelCut, requestPaste,
  } = clip;
  const { startFolderRename } = rename;

  // 外部图片失效只重载当前显示里对应路径的图片，不改正文、草稿或撤销历史。
  // 阅读模式的失败占位符没有重试按钮：同步临时切到编辑渲染点一下重试，再恢复阅读渲染。
  useEffect(() => {
    let token = 0;
    const frames = new Set<number>();
    const scheduleTokenRefresh = (
      root: ParentNode,
      path: string,
      refreshToken: number,
    ): void => {
      const frame = window.requestAnimationFrame(() => {
        frames.delete(frame);
        refreshDisplayedMedia(root, path, refreshToken);
      });
      frames.add(frame);
    };
    const stop = api.mediaEvents.start((event) => {
      const root = document.querySelector(".editor");
      if (root === null) {
        return;
      }
      token += 1;
      const refreshToken = token;
      if (!refreshDisplayedMedia(root, event.path, refreshToken)) {
        scheduleTokenRefresh(root, event.path, refreshToken);
        return;
      }
      flushSync(() => setMediaRetryPath(event.path));
      try {
        refreshDisplayedMedia(root, event.path, refreshToken);
      } finally {
        flushSync(() => setMediaRetryPath(null));
      }
      refreshDisplayedMedia(root, event.path, refreshToken);
      scheduleTokenRefresh(root, event.path, refreshToken);
    });
    return () => {
      stop();
      for (const frame of frames) {
        window.cancelAnimationFrame(frame);
      }
      frames.clear();
    };
  }, [api, setMediaRetryPath]);

  // 进入主界面后静默检查一次更新；失败不打扰，检查期间用户进入设置则不补提示。
  useEffect(() => {
    if (screen.status !== "ready") {
      return;
    }
    const timer = window.setTimeout(() => {
      void settings.checkStartupUpdate();
    }, STARTUP_CHECK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [screen.status, settings]);

  // 外部改动：副本已由 api/events.ts 更新，这里把变化带到编辑器、页签与自动保存。
  useEffect(
    () =>
      startExternalChanges({
        events: api.events,
        autosave,
        editor,
        image,
        workspace,
        leaveEditor,
        prepareBody,
        onWatchEvent: refreshFoldersIfReady,
      }),
    [api, autosave, editor, image, prepareBody, workspace, refreshFoldersIfReady],
  );

  /*
   * shortcut: 外部新建/删除空文件夹不产生 watch:change；文件夹列表只在进库、本批自己
   * 的文件夹操作返回后、每次 watch:change 之后与窗口重新获得焦点时重取。升级时机：
   * watch 支持目录事件，或需要即时反映外部空文件夹变化时。
   */
  useEffect(() => {
    if (screen.status !== "ready") {
      return;
    }
    const onFocus = (): void => {
      refreshFoldersIfReady();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
    };
  }, [screen.status, rootGen, refreshFoldersIfReady]);

  // 后端 OnClose 在关窗前调 window.__flush；页面只负责把没保存的写一遍。
  // 换库会换 autosave，布局阶段同步替换钩子，避免旧 hook 把旧正文发到新库。
  useLayoutEffect(() => installFlush(autosave), [autosave]);

  // 编辑器草稿变化后回收“编辑器已释放且不再被任何草稿引用”的图片预览。
  useEffect(
    () => startImageCleanup(editor, image, space.active),
    [editor, image, space.active],
  );

  // 没存完时后端再调 window.__closeAsk，等用户在页面里选。
  useLayoutEffect(() => installCloseAsk(autosave), [autosave]);

  // 编辑器只有自己聚焦时才收到 Ctrl+S；焦点在目录或页签上也要能存，且别让 WebView 弹保存页。
  useEffect(
    () =>
      installSaveShortcut({
        autosave,
        settings,
        activeId: activeKey,
      }),
    [autosave, settings, activeKey],
  );

  // 目录快捷键：只在焦点位于目录内、非输入/编辑器、无浮层且不在输入法组合中时生效。
  useEffect(() => {
    if (screen.status !== "ready") {
      return;
    }
    return installLibraryShortcuts({
      selection,
      visible: () => visibleSelectionRef.current,
      isFolderExpanded: (path) => !library.treeState().collapsed.has(path),
      toggleFolder: (path) => library.toggle(path),
      openNote: (item) => {
        const note = api.cache.getTarget({ path: item.path });
        if (note !== undefined) {
          openNote(targetOfNote(note), "open");
        }
      },
      editNote: (item) => {
        const note = api.cache.getTarget({ path: item.path });
        if (note !== undefined) {
          void noteActions.table.run("edit", { target: targetOfNote(note) });
        }
      },
      renameFolder: (item) => {
        startFolderRename(item.path);
      },
      deleteNote: (item) => {
        const note = api.cache.getTarget({ path: item.path });
        if (note !== undefined) {
          void noteActions.table.run("delete", { target: targetOfNote(note) });
        }
      },
      deleteSelection: (items) => {
        requestDeleteSelection(items);
      },
      copySelection: copySelectionToClipboard,
      cutSelection: cutSelectionToClipboard,
      pasteClipboard: requestPaste,
      cancelCut,
      duplicateNote: (item) => {
        const note = api.cache.getTarget({ path: item.path });
        if (note !== undefined) {
          void noteActions.table.run("duplicate", { target: targetOfNote(note) });
        }
      },
      duplicateNotes: (items) => {
        requestDuplicateNotes(items);
      },
      newNote: openCreateFromSelection,
      newFolder: openFolderFromSelection,
      openContextMenu: (item) => {
        libraryMenuOpener.current?.(item);
      },
      isOverlayOpen: () =>
        document.querySelector(
          '[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], [role="menu"][data-state="open"]',
        ) !== null,
      isBusy: () => directoryBusyRef.current,
    });
  }, [
    screen.status, selection, library, api, noteActions, openNote, requestDeleteSelection,
    requestDuplicateNotes, copySelectionToClipboard, cutSelectionToClipboard, requestPaste,
    cancelCut, openCreateFromSelection, openFolderFromSelection, startFolderRename,
    visibleSelectionRef, libraryMenuOpener, directoryBusyRef,
  ]);

  function switchDeps() {
    return { current: sessionRef.current, boot, newSession: createSession, replaceSession: setSession };
  }

  function changeWorkspace(item?: Project) {
    const deps = switchDeps();
    if (!item) return runChangeWorkspace(deps);
    return runChangeWorkspace(deps, async () => {
      if (screen.status === "ready") return control.api.openProject(item, screen.gen);
      // 关闭项目后空会话 gen 为 0，后端实际代际由 BootState 提供。
      const latest = await control.api.bootState();
      if (!latest.ok) return latest;
      if (latest.data.root) return { ok: false, code: 0, message: messageOf(undefined) };
      return control.api.openProject(item, latest.data.gen);
    });
  }

  function unbindWorkspace() {
    return runUnbindWorkspace(switchDeps());
  }

  // 没有打开的页签时回到编辑态；切页签保持当前模式，换库会建新 session 默认也是 edit。
  useEffect(() => {
    if (activeKey === null) {
      editor.setMode("edit");
    }
  }, [editor, activeKey]);

  // 新建成功后焦点交给编辑器；等新页签的编辑器挂载并完成一帧布局再聚焦。
  useEffect(() => {
    if (!view.DocumentEditor || view.activeCacheNote?.body === undefined || focusEditorKey === null || activeKey !== focusEditorKey) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusEditorArea();
      setFocusEditorKey(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusEditorKey, activeKey, view.DocumentEditor, view.activeCacheNote?.body, setFocusEditorKey]);

  return { changeWorkspace, unbindWorkspace };
}
