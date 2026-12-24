import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
} from "react";
import { buildPaletteCommands, createGlobalCommands, createNoteActions } from "../actions/index.ts";
import { restoreDialogFocus } from "../focus.ts";
import { createViewport, leaveEditor } from "../../features/editor/index.ts";
import type { NoteDialogClosed } from "../../features/form/index.ts";
import {
  createLocationFor, folderChoices, noteSelectionItem, selectionItemsInTree,
} from "../../features/library/index.ts";
import type { SelectionItem } from "../../features/library/index.ts";
import { useBodySearch } from "./useBodySearch.ts";
import { useNoteContent } from "./useNoteContent.ts";
import { orderRows } from "../../features/search/index.ts";
import { matchesTag } from "../../features/tag-filter/index.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { NoteRef, NoteTarget } from "../../shared/types.ts";
import type { useAppState } from "./useAppState.ts";

export function useWorkspace(
  state: ReturnType<typeof useAppState>,
) {
  const {
    boot, appearance, fonts, projects, editorWidth: editorWidthPrefs, session, sessionRef, settings, api, library, selection,
    search, tagFilter, form, folderDialog, editor, image, workspace, autosave, setDeleting,
    setDeletingNotes, setFolderDelete, setFolderRename, folderRenameRef, setTransferPrompt,
    pickerSignatureRef, setDirectoryBusy, directoryBusyRef, deleteFocusRef,
    deleteConfirmPendingRef, deleteFocusFrameRef, setBlockingNotice, toast, setFocusEditorKey,
    reportSessionFailure,
  } = state;

  const handleNoteDialogClosed = useCallback((closed: NoteDialogClosed): void => {
    restoreDialogFocus(closed);
  }, []);

  const noteActions = useMemo(
    () =>
      createNoteActions({
        api: session.api,
        form: session.form,
        reportFailure: reportSessionFailure,
        requestDelete: (target) => {
          if (
            sessionRef.current === session &&
            session.api.gen() > 0 &&
            !directoryBusyRef.current
          ) {
            setDeleting(target);
          }
        },
      }),
    [session, reportSessionFailure, sessionRef, directoryBusyRef, setDeleting],
  );

  const screen = useSyncExternalStore(boot.subscribe, boot.get, boot.get);
  const { theme } = useSyncExternalStore(appearance.subscribe, appearance.get, appearance.get);
  const editorWidth = useSyncExternalStore(
    editorWidthPrefs.subscribe,
    editorWidthPrefs.get,
    editorWidthPrefs.get,
  );
  const libraryView = useSyncExternalStore(library.subscribe, library.get, library.get);
  const libraryTree = useSyncExternalStore(
    library.subscribe,
    library.treeState,
    library.treeState,
  );
  const query = useSyncExternalStore(search.subscribe, search.get, search.get);
  const activeTag = useSyncExternalStore(tagFilter.subscribe, tagFilter.get, tagFilter.get);
  const space = useSyncExternalStore(workspace.subscribe, workspace.get, workspace.get);
  const [showOutline, setShowOutline] = useState(false);
  const [viewport] = useState(createViewport);
  const tabKeys = useMemo(() => space.tabs.map((tab) => noteKey(tab)), [space.tabs]);
  useLayoutEffect(() => viewport.retain(new Set()), [session, viewport]);
  useEffect(() => viewport.retain(new Set(tabKeys)), [viewport, tabKeys]);
  const imageDrafts = useSyncExternalStore(image.subscribe, image.drafts, image.drafts);
  const locationOptions = useMemo(
    () => folderChoices(libraryTree.folders),
    [libraryTree.folders],
  );

  /** 目录就绪、当前会话与代际有效且不忙时才打开新建入口。 */
  const canCreate = useCallback(
    (): boolean =>
      sessionRef.current === session &&
      api.gen() > 0 &&
      libraryView.status === "ready" &&
      !directoryBusyRef.current,
    [sessionRef, session, api, libraryView.status, directoryBusyRef],
  );

  const openCreateAt = useCallback(
    (dir: string | null): void => {
      if (canCreate()) {
        form.openCreate(dir);
      }
    },
    [canCreate, form],
  );

  const openFolderDialogAt = useCallback(
    (parent: string | null): void => {
      if (canCreate()) {
        folderDialog.open(parent);
      }
    },
    [canCreate, folderDialog],
  );

  const createLocationFromSelection = useCallback((): string | null => {
    const selected = selection.get().selected;
    const filtered = search.get().trim() !== "" || tagFilter.get() !== null;
    // 筛选结果不承担目录结构管理：有选中时不根据筛选结果猜新建位置，必须由用户明确选择。
    if (filtered && selected.length > 0) {
      return null;
    }
    const location = createLocationFor(selected);
    return location.kind === "resolved" ? location.dir : null;
  }, [selection, search, tagFilter]);

  const openCreateFromSelection = useCallback((): void => {
    openCreateAt(createLocationFromSelection());
  }, [openCreateAt, createLocationFromSelection]);

  const openFolderFromSelection = useCallback((): void => {
    openFolderDialogAt(createLocationFromSelection());
  }, [openFolderDialogAt, createLocationFromSelection]);

  /** 新建文件夹成功后用返回的真实路径重取目录列表，再展开父目录并把新文件夹滚到可见。 */
  const handleFolderCreated = useCallback(
    (path: string): void => {
      if (sessionRef.current !== session || api.gen() <= 0 || path === "") {
        return;
      }
      void (async () => {
        const outcome = await library.refreshFolders();
        if (sessionRef.current !== session || api.gen() <= 0) {
          return;
        }
        if (!outcome.ok) {
          // 目录重取失败已按目录加载失败展示重试，不用旧列表伪造新目录。
          return;
        }
        search.set("");
        tagFilter.set(null);
        setShowOutline(false);
        library.reveal(path);
      })();
    },
    [sessionRef, session, api, library, search, tagFilter],
  );

  const refreshFoldersIfReady = useCallback((): void => {
    if (library.get().status === "ready") {
      void library.refreshFolders();
    }
  }, [library]);

  const globalCommands = useMemo(
    () =>
      createGlobalCommands({
        openCreate: openCreateFromSelection,
        openCreateFolder: openFolderFromSelection,
        saveNow: (key) => autosave.saveNow(key),
        refreshOrder: () => library.refreshOrder(),
        locateActive: (target) => {
          search.set("");
          tagFilter.set(null);
          setShowOutline(false);
          library.reveal(target.path);
        },
        openSettings: () => settings.open(),
      }),
    [
      openCreateFromSelection,
      openFolderFromSelection,
      autosave,
      library,
      settings,
      search,
      tagFilter,
    ],
  );

  const activeKey = space.active === null ? null : noteKey(space.active);
  const activeCacheNote =
    space.active === null ? undefined : api.cache.getTarget(space.active);
  const activeTarget =
    activeCacheNote === undefined ? null : targetOfNote(activeCacheNote);

  const paletteCommands = useMemo(
    () =>
      buildPaletteCommands({
        noteActions: noteActions.table,
        globalCommands: globalCommands.table,
        activeTarget,
      }),
    [noteActions, globalCommands, activeTarget],
  );

  const allRows = libraryView.status === "ready" ? libraryView.rows : [];
  const allTagCandidates = api.cache.tagCandidates();
  const tagCandidateNames = allTagCandidates.map((candidate) => candidate.tag);
  const reportRead = useCallback((message: string) => toast.show(message, {tone:"danger"}), [toast]);
  const scores = useBodySearch(api, allRows, query, reportRead);
  const matchedRows = allRows.filter((row) => matchesTag(row, activeTag));
  const visibleRows = orderRows(matchedRows, query, row => scores?.get(row.path));
  const treeMode = query.trim() === "" && activeTag === null;
  const paletteTargets = new Map(
    allRows.map((row) => [
      noteKey({ id: row.id, path: row.path }),
      { id: row.id, path: row.path, baseMtime: row.mtime },
    ]),
  );
  const paletteNotes = allRows.map((row) => ({
    id: noteKey({ id: row.id, path: row.path }),
    title: row.title,
  }));
  // 目录快捷键与选中范围使用同一份可见行快照：树模式含文件夹行，筛选模式只有结果笔记。
  const visibleSelectionItems: SelectionItem[] =
    libraryView.status === "ready"
      ? treeMode
        ? selectionItemsInTree(allRows, libraryTree.collapsed, libraryTree.folders)
        : visibleRows.map((row) => noteSelectionItem(row))
      : [];
  const visibleSelectionRef = useRef<readonly SelectionItem[]>([]);
  visibleSelectionRef.current = visibleSelectionItems;
  /** 捕获关闭删除确认框后的焦点归位顺序：优先选中/焦点行，其次相邻可见行。 */

  const libraryMenuOpener = useRef<((item: SelectionItem) => void) | null>(null);
  // 无结果空态唯一恢复按钮：先清搜索（保留标签），清完仍为空再显示查看全部。
  const emptyRecovery =
    query !== ""
      ? { label: "清空搜索", onClick: () => search.set("") }
      : activeTag !== null
        ? { label: "查看全部", onClick: () => tagFilter.set(null) }
        : undefined;

  useEffect(() => {
    sessionRef.current = session;
  }, [session, sessionRef]);

  // 换库/解绑后旧会话的确认框与焦点请求都属于旧目标，不能带进新会话。
  useEffect(() => {
    setDeleting(null);
    setDeletingNotes(null);
    setFolderDelete(null);
    folderRenameRef.current = null;
    setFolderRename(null);
    setTransferPrompt(null);
    pickerSignatureRef.current = "";
    directoryBusyRef.current = false;
    deleteConfirmPendingRef.current = false;
    if (deleteFocusFrameRef.current !== null) {
      window.cancelAnimationFrame(deleteFocusFrameRef.current);
      deleteFocusFrameRef.current = null;
    }
    deleteFocusRef.current = null;
    setDirectoryBusy(false);
    setBlockingNotice(null);
    setShowOutline(false);
    setFocusEditorKey(null);
  }, [
    deleteConfirmPendingRef, deleteFocusFrameRef, deleteFocusRef, directoryBusyRef,
    folderRenameRef, pickerSignatureRef, session, setBlockingNotice, setDeleting,
    setDeletingNotes, setDirectoryBusy, setFocusEditorKey, setFolderDelete, setFolderRename,
    setTransferPrompt,
  ]);

  // 外观偏好（主题与代码块展示）是用户级的：尽快读并应用，不等启动选夹结束。
  useEffect(() => {
    void fonts.load();
    void appearance.load();
    void editorWidthPrefs.load();
  }, [appearance, fonts, editorWidthPrefs]);

  useEffect(() => {
    void boot.load();
  }, [boot]);

  const rootPath = screen.status === "ready" ? screen.root : null;
  const rootGen = screen.status === "ready" ? screen.gen : 0;
  useEffect(() => {
    if (screen.status === "ready" || screen.status === "picking") void projects.load(rootGen);
  }, [projects, rootGen, screen.status]);

  // 进库之后先同步会话代际再读整库；换库/重新启用同路径都是新代际，必须重读可信快照。
  useEffect(() => {
    if (rootPath !== null && rootGen > 0) {
      api.setGen(rootGen);
      void library.load();
    }
  }, [rootPath, rootGen, api, library]);

  // 恢复信号只在进库后消费一次；再次渲染或重取启动状态都不会重复提示。
  useEffect(() => {
    if (screen.status === "ready" && boot.takeRecovered()) {
      toast.show("上次没做完的操作已撤回。");
    }
  }, [boot, screen, toast]);

  // 整库数据就绪才同步标签可用性；搜索无结果与加载中不能清掉当前筛选。
  useEffect(() => {
    if (libraryView.status !== "ready") {
      return;
    }
    tagFilter.syncAvailable(api.cache.tagCandidates().map((candidate) => candidate.tag));
  }, [libraryView, tagFilter, api]);

  // 搜索词或标签条件改变时清空选择，不保留已经不可见的选中项；换库随新会话的 store 清空。
  useEffect(() => {
    selection.clear();
  }, [selection, query, activeTag]);

  /**
   * 第一次打开时把磁盘正文换成显示格式（相对图片地址换协议地址）；
   * 已经有草稿就保留，别把用户没存的正文盖掉。
   */
  const prepareBody = useCallback(
    (ref: NoteRef): void => {
      if (editor.hasDraft(ref)) {
        return;
      }
      const note = api.cache.getTarget(ref);
      if (note?.body !== undefined) {
        editor.setBody(ref, image.toDisplay(note.body, note.path));
      }
    },
    [api, editor, image],
  );

  const [revision,retry] = useState(0);
  const DocumentEditor = useNoteContent(session,activeCacheNote,prepareBody,reportRead,revision);
  const openNote = useCallback(
    (target: NoteTarget, mode: "open" | "activate"): void => {
      retry(n=>n+1);
      prepareBody(target);
      leaveEditor();
      library.reveal(target.path);
      if (mode === "open") {
        workspace.open({ id: target.id, path: target.path });
      } else {
        workspace.activate(noteKey(target));
      }
    },
    [prepareBody, library, workspace],
  );

  return {
    DocumentEditor, visibleSelectionItems, prepareBody, visibleSelectionRef, setShowOutline, noteActions,
    screen, space, openCreateFromSelection, openFolderFromSelection, refreshFoldersIfReady,
    activeKey, libraryMenuOpener, rootGen, openNote, handleNoteDialogClosed, theme,
    editorWidth, selectEditorWidth: editorWidthPrefs.selectWidth,
    libraryView, libraryTree, showOutline, viewport, tabKeys, imageDrafts, locationOptions,
    openCreateAt, openFolderDialogAt, handleFolderCreated, activeCacheNote, paletteCommands,
    allRows, allTagCandidates, tagCandidateNames, visibleRows, treeMode, paletteTargets,
    paletteNotes, emptyRecovery, rootPath,
  };
}
