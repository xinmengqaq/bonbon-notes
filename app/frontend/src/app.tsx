import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";
import {
  applyCopySuccess,
  applyMoveSuccess,
  buildPaletteCommands,
  confirmDeleteSelection,
  createGlobalCommands,
  createNoteActions,
  duplicateNotes,
  inspectDeleteSelection,
  precheckTransfer,
  removeNote,
  removeNotes,
  renameFolderInline,
  runLibraryMenuAction,
  submitTransfer,
} from "./app-actions.ts";
import type {
  DeleteSelectionPlan,
  TransferPlan,
  TransferSubmitOutcome,
} from "./app-actions.ts";
import {
  focusLibraryRow,
  isUsableOutsideDeleteFocus,
  planDeleteFocus,
  restoreDeleteFocus,
  restoreDialogFocus,
} from "./app-focus.ts";
import type { DeleteFocusPlan } from "./app-focus.ts";
import { migrateTargetPath, remapOpenDraftImages, startExternalChanges } from "./app-events.ts";
import { refreshDisplayedMedia, startImageCleanup, uploadImageDraft } from "./app-images.ts";
import {
  changeWorkspace as runChangeWorkspace,
  createControl,
  createSession,
  unbindWorkspace as runUnbindWorkspace,
} from "./app-session.ts";
import type { Session } from "./app-session.ts";
import { installLibraryShortcuts, installSaveShortcut } from "./app-shortcuts.ts";
import {
  ClosePromptDialog,
  SaveButton,
  SaveFailureDialog,
  SaveStatus,
  installCloseAsk,
  installFlush,
} from "./features/autosave/index.ts";
import { BootScreen, PendingRecoveryPanel } from "./features/boot/index.ts";
import { Outline } from "./features/outline/index.ts";
import { createViewport, EditorPane, ReadingToggle, WordCount, focusEditorArea, leaveEditor } from "./features/editor/index.ts";
import { NoteDialog } from "./features/form/index.ts";
import type { NoteDialogClosed } from "./features/form/index.ts";
import {
  FolderPicker,
  Library,
  NewFolderDialog,
  alreadyAtDestinationMessage,
  clipboardAvailable,
  clipboardCutAvailable,
  clipboardSettledCut,
  createLocationFor,
  deletePromptOf,
  folderChoices,
  folderNameOf,
  folderPathLabel,
  folderSelectionItem,
  libraryOperationsFor,
  mergeDeleteSelection,
  noteSelectionItem,
  renameFolderFieldOf,
  renameFolderUnchanged,
  selectionItemsInTree,
  selectionKey,
  selectionSignature,
  transferDoneMessage,
  transferFailureTitle,
  transferPromptOf,
} from "./features/library/index.ts";
import type {
  FolderRenameView,
  LibraryMenuActionId,
  LibraryMenuTarget,
  SelectionItem,
  TransferOp,
} from "./features/library/index.ts";
import { CommandPalette, SearchField, matches, orderRows } from "./features/search/index.ts";
import {
  SettingsButton,
  SettingsDialog,
  createSettingsStore,
} from "./features/settings/index.ts";
import type { WorkspaceActionResult } from "./features/settings/index.ts";
import {
  MainEmpty,
  Shell,
  ToastHost,
  WindowControls,
  createToastStore,
  failureFeedback,
} from "./features/shell/index.ts";
import { TagFilter, matchesTag } from "./features/tag-filter/index.ts";
import { TabBar } from "./features/workspace/index.ts";
import type { TabItem } from "./features/workspace/index.ts";
import type { Failed } from "./shared/call.ts";
import { copyItemsMessageOf, messageOf, moveItemsMessageOf } from "./shared/errors.ts";
import { noteKey, targetOfNote } from "./shared/target.ts";
import type { NoteRef, NoteTarget } from "./shared/types.ts";
import { ConfirmDialog, ConfirmSummary, Icon, IconButton } from "./ui-kit/index.ts";

/** 组合根：跨模块的编排在这里；纯逻辑拆到同层 app-*.ts，只由这里调用。 */
interface FolderDeletePrompt {
  /** 发起/上次确认时的选择快照签名；重取期间变化就安全停下。 */
  readonly signature: string;
  readonly plan: DeleteSelectionPlan;
  /** 2004 后重新取数再次确认：文案说明内容已变化。 */
  readonly changed: boolean;
}

interface FolderRenameDraft {
  readonly path: string;
  readonly name: string;
  readonly pending: boolean;
  readonly error: string | null;
  readonly invalid: boolean;
}

/** 移动/复制确认框的来源：选区/目录选择窗口或剪贴板粘贴；各自在自己的状态被替换后失效。 */
type TransferPromptOrigin =
  | { readonly kind: "selection"; readonly signature: string }
  | { readonly kind: "clipboard"; readonly revision: number };

interface TransferPromptState {
  readonly plan: TransferPlan;
  /** 2004 重新预检再次确认时提示内容已变化。 */
  readonly changed: boolean;
  readonly origin: TransferPromptOrigin;
}

const NO_CUT_KEYS: ReadonlySet<string> = new Set();

export function App() {
  const [control] = useState(createControl);
  const { boot, appearance, fonts } = control;
  const [session, setSession] = useState(createSession);
  const sessionRef = useRef(session);
  const changeWorkspaceRef = useRef<() => Promise<WorkspaceActionResult>>(() =>
    Promise.resolve({ status: "failed", message: messageOf(undefined) }),
  );
  const unbindWorkspaceRef = useRef<() => Promise<WorkspaceActionResult>>(() =>
    Promise.resolve({ status: "failed", message: messageOf(undefined) }),
  );
  const [settings] = useState(() =>
    createSettingsStore({
      openExternal: control.api.openExternal,
      getPlatform: control.api.platformInfo,
      subscribeUpdateProgress: control.api.subscribeUpdateProgress,
      downloadUpdate: control.api.downloadUpdate,
      openInstaller: control.api.openUpdateInstaller,
      changeWorkspace: () => changeWorkspaceRef.current(),
      unbindWorkspace: () => unbindWorkspaceRef.current(),
    }),
  );

  const {
    api,
    library,
    selection,
    clipboard,
    search,
    tagFilter,
    form,
    folderDialog,
    folderPicker,
    editor,
    image,
    workspace,
    autosave,
  } = session;
  const clipboardState = useSyncExternalStore(clipboard.subscribe, clipboard.get);
  const cutKeys = clipboardCutAvailable(clipboardState, api.gen())
    ? new Set(clipboardState.items.map(selectionKey))
    : NO_CUT_KEYS;
  /** 正在等确认删除的目标快照；null 时不弹确认框。 */
  const [deleting, setDeleting] = useState<NoteTarget | null>(null);
  /** 正在等确认的批量删除快照；null 时不弹批量删除确认框。 */
  const [deletingNotes, setDeletingNotes] = useState<NoteTarget[] | null>(null);
  /** 正在等确认的文件夹/混合删除计划；null 时不弹确认框。 */
  const [folderDelete, setFolderDelete] = useState<FolderDeletePrompt | null>(null);
  /** 行内重命名的文件夹与输入状态；null 时目录行为普通显示。 */
  const [folderRename, setFolderRename] = useState<FolderRenameDraft | null>(null);
  const folderRenameRef = useRef<FolderRenameDraft | null>(null);
  /** 移动/复制预检后的确认计划；null 时不弹确认框。 */
  const [transferPrompt, setTransferPrompt] = useState<TransferPromptState | null>(null);
  /** 打开目录选择窗口时捕获的选择签名；预检前核对选择未变。 */
  const pickerSignatureRef = useRef("");
  /** 复制与删除进行中（逐篇等待保存、提交）：目录置忙碌并阻止重复提交。 */
  const [directoryBusy, setDirectoryBusy] = useState(false);
  const directoryBusyRef = useRef(false);
  /** 删除确认框关闭后的目录焦点归位计划与所属会话；只在对应对话框存续期间存在。 */
  const deleteFocusRef = useRef<{
    plan: DeleteFocusPlan;
    session: Session;
    confirmClosed: boolean;
    needsBlocking: boolean;
    blockingClosed: boolean;
  } | null>(null);
  /** 删除请求在途：先不归位，等提交完成且对话框退场后再回目录。 */
  const deleteConfirmPendingRef = useRef(false);
  /** 同一帧只排一次回焦尝试，避免关闭与删除完成各排一帧重复抢焦点。 */
  const deleteFocusFrameRef = useRef<number | null>(null);
  /** 删除失败 2008 打开的阻塞提示框：由删除流程接管其关闭回焦，非删除流程沿用默认行为。 */
  const deleteBlockingOwnedRef = useRef(false);
  /** 只有必须停下处理的失败（2008）才留在确认框里。 */
  const [blockingNotice, setBlockingNotice] = useState<{ title: string; message: string } | null>(
    null,
  );
  /** 一次性结果的轻提示队列；宿主由 shell 统一挂载。 */
  const [toast] = useState(createToastStore);
  /** 新建成功后要把焦点交给编辑器的那篇；存目标身份键，null 表示没有待处理的焦点请求。 */
  const [focusEditorKey, setFocusEditorKey] = useState<string | null>(null);
  /** 命令面板开关；命令与笔记分别由下面的根层编排提供。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 阅读模式占位符刷新期间临时借用编辑渲染露重试按钮；刷新完立即恢复，不改用户模式。 */
  const [mediaRetryPath, setMediaRetryPath] = useState<string | null>(null);

  const reportFailure = useCallback(
    (title: string, failure: Failed): void => {
      const feedback = failureFeedback(title, failure);
      if (feedback.carrier === "dialog") {
        // 非删除流程的阻塞提示不接管关闭回焦；删除流程会在调用后重新标记。
        deleteBlockingOwnedRef.current = false;
        setBlockingNotice({ title: feedback.title, message: feedback.message });
        return;
      }
      toast.show(feedback.message, { tone: "danger" });
    },
    [toast],
  );

  /** 旧会话迟到的失败反馈不能弹到新会话：会话引用和当前代际都核对。 */
  const reportSessionFailure = useCallback(
    (title: string, failure: Failed): void => {
      if (sessionRef.current !== session || session.api.gen() <= 0) {
        return;
      }
      reportFailure(title, failure);
    },
    [session, reportFailure],
  );

  const setRenameState = useCallback(
    (update: (current: FolderRenameDraft | null) => FolderRenameDraft | null): void => {
      const next = update(folderRenameRef.current);
      if (next === folderRenameRef.current) {
        return;
      }
      folderRenameRef.current = next;
      setFolderRename(next);
    },
    [],
  );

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
    [session, reportSessionFailure],
  );

  const screen = useSyncExternalStore(boot.subscribe, boot.get, boot.get);
  const { theme } = useSyncExternalStore(appearance.subscribe, appearance.get, appearance.get);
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
    [session, api, libraryView.status],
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
    [session, api, library, search, tagFilter],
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
  const matchedRows = allRows.filter((row) => matches(row, query) && matchesTag(row, activeTag));
  const visibleRows = orderRows(matchedRows, query);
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
  }, [session]);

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
  }, [session]);

  // 外观偏好（主题与代码块展示）是用户级的：尽快读并应用，不等启动选夹结束。
  useEffect(() => {
    void fonts.load();
    void appearance.load();
  }, [appearance, fonts]);

  useEffect(() => {
    void boot.load();
  }, [boot]);

  const rootPath = screen.status === "ready" ? screen.root : null;
  const rootGen = screen.status === "ready" ? screen.gen : 0;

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
      if (note !== undefined) {
        editor.setBody(ref, image.toDisplay(note.body, note.path));
      }
    },
    [api, editor, image],
  );

  const openNote = useCallback(
    (target: NoteTarget, mode: "open" | "activate"): void => {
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
  }, [api]);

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
        const note = api.cache.getTarget({ id: item.id, path: item.path });
        if (note !== undefined) {
          openNote(targetOfNote(note), "open");
        }
      },
      editNote: (item) => {
        const note = api.cache.getTarget({ id: item.id, path: item.path });
        if (note !== undefined) {
          void noteActions.table.run("edit", { target: targetOfNote(note) });
        }
      },
      renameFolder: (item) => {
        startFolderRename(item.path);
      },
      deleteNote: (item) => {
        const note = api.cache.getTarget({ id: item.id, path: item.path });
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
        const note = api.cache.getTarget({ id: item.id, path: item.path });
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
    screen.status,
    selection,
    library,
    api,
    noteActions,
    openNote,
    requestDeleteSelection,
    requestDuplicateNotes,
    copySelectionToClipboard,
    cutSelectionToClipboard,
    requestPaste,
    cancelCut,
    openCreateFromSelection,
    openFolderFromSelection,
    startFolderRename,
  ]);

  const changeWorkspace = useCallback(
    (): Promise<WorkspaceActionResult> =>
      runChangeWorkspace({
        current: sessionRef.current,
        boot,
        newSession: createSession,
        replaceSession: setSession,
      }),
    [boot],
  );

  const unbindWorkspace = useCallback(
    (): Promise<WorkspaceActionResult> =>
      runUnbindWorkspace({
        current: sessionRef.current,
        boot,
        newSession: createSession,
        replaceSession: setSession,
      }),
    [boot],
  );

  useEffect(() => {
    changeWorkspaceRef.current = changeWorkspace;
    unbindWorkspaceRef.current = unbindWorkspace;
  }, [changeWorkspace, unbindWorkspace]);

  // 没有打开的页签时回到编辑态；切页签保持当前模式，换库会建新 session 默认也是 edit。
  useEffect(() => {
    if (activeKey === null) {
      editor.setMode("edit");
    }
  }, [editor, activeKey]);

  // 新建成功后焦点交给编辑器；等新页签的编辑器挂载并完成一帧布局再聚焦。
  useEffect(() => {
    if (focusEditorKey === null || activeKey !== focusEditorKey) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusEditorArea();
      setFocusEditorKey(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusEditorKey, activeKey]);

  if (screen.status !== "ready") {
    return (
      <>
        <BootScreen
          screen={screen}
          onPick={() => void boot.pick()}
          onRetry={() => void boot.retry()}
          onRetryPending={(path) => void boot.retryPending(path)}
          windowControls={<WindowControls className="window-controls--boot" />}
        />
        {/* 关窗握手在启动页也会走，确认框不能等进库后才挂。 */}
        <ClosePromptDialog store={autosave} />
        <ToastHost store={toast} />
      </>
    );
  }

  function activateTab(key: string): void {
    const tab = workspace.get().tabs.find((item) => noteKey(item) === key);
    if (tab === undefined) {
      return;
    }
    const note = api.cache.getTarget(tab);
    if (note === undefined) {
      return;
    }
    openNote(targetOfNote(note), "activate");
  }

  function handleLibraryMenuAction(
    actionId: LibraryMenuActionId,
    context: LibraryMenuTarget,
  ): void {
    void runLibraryMenuAction(actionId, context, {
      api,
      actions: {
        run: async (id, ctx) => {
          if (sessionRef.current !== session || api.gen() === 0) {
            return false;
          }
          return noteActions.table.run(id, ctx);
        },
      },
      reportFailure: reportSessionFailure,
      writeClipboard: async (text) => {
        if (navigator.clipboard === undefined) {
          throw new Error("剪贴板不可用");
        }
        await navigator.clipboard.writeText(text);
      },
      requestDeleteSelection,
      requestCopy: copySelectionToClipboard,
      requestCut: cutSelectionToClipboard,
      requestPaste,
      requestCreateNote: (dir) => openCreateAt(dir),
      requestCreateFolder: (parent) => openFolderDialogAt(parent),
      requestTransfer,
      requestFolderRename: startFolderRename,
    });
  }

  function runPaletteCommand(id: string): void {
    const command = paletteCommands.find((entry) => entry.id === id);
    if (command !== undefined) {
      void command.run();
    }
  }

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

  const deletingNote = deleting === null ? undefined : api.cache.getTarget(deleting);
  const deletingTitle =
    deletingNote === undefined || deletingNote.title.trim() === ""
      ? "没有标题"
      : deletingNote.title.trim();
  const folderPrompt =
    folderDelete === null
      ? null
      : deletePromptOf({
          folders: folderDelete.plan.folders,
          notes: folderDelete.plan.notes.length,
          changed: folderDelete.changed,
        });
  const renamingView: FolderRenameView | null =
    folderRename === null
      ? null
      : {
          ...folderRename,
          onChange: (name) => changeFolderRename(folderRename.path, name),
          onSubmit: () => submitFolderRename(folderRename.path),
          onCancel: (reason) => cancelFolderRename(folderRename.path, reason),
        };
  const transferPromptText =
    transferPrompt === null
      ? null
      : transferPromptOf({
          op: transferPrompt.plan.op,
          dest: transferPrompt.plan.dest,
          precheck: transferPrompt.plan.precheck,
          changed: transferPrompt.changed,
        });

  const activeNote = activeCacheNote;
  const tabItems: TabItem[] = [];
  for (const ref of space.tabs) {
    const note = api.cache.getTarget(ref);
    if (note !== undefined) {
      tabItems.push({ id: noteKey(ref), title: note.title, cover: note.cover });
    }
  }

  const topbar =
    tabItems.length > 0 && activeKey !== null ? (
      <TabBar
        items={tabItems}
        activeId={activeKey}
        coverUrl={image.coverUrl}
        onActivate={activateTab}
        onClose={(key) => {
          leaveEditor();
          workspace.close(key);
          const next = workspace.get().active;
          if (next !== null) {
            prepareBody(next);
          }
        }}
        statusOf={(key) => autosave.phaseOf(key)}
        subscribeStatus={autosave.subscribe}
        onCreate={libraryView.status === "ready" ? openCreateFromSelection : undefined}
        trailing={
          <>
            <ReadingToggle store={editor} />
            <SaveButton store={autosave} noteId={activeKey} />
            <SaveStatus store={autosave} noteId={activeKey} />
            <WordCount store={editor} />
          </>
        }
      />
    ) : undefined;

  const main =
    activeNote === undefined ? (
      <MainEmpty onCreate={libraryView.status === "ready" ? openCreateFromSelection : undefined} />
    ) : (
      <EditorPane
        viewport={viewport}
        blossom={theme === "blossom"}
        store={editor}
        note={activeNote}
        onEdit={(target, body) => {
          editor.setBody(target, body);
          autosave.touch(target);
        }}
        onSaveShortcut={() =>
          autosave.saveNow(noteKey(activeNote), targetOfNote(activeNote))
        }
        imageDrafts={imageDrafts}
        onImageDraftCreate={(draft) => {
          // 插入图片时捕获目标；完成通知、换库与目标有效性的判断都在 app-images。
          void uploadImageDraft(targetOfNote(activeNote), draft, {
            image,
            editor,
            autosave,
            cache: api.cache,
            resolveTarget: api.resolveTarget,
            isCurrentSession: () => sessionRef.current === session && api.gen() > 0,
            showError: (message) => toast.show(message, { tone: "danger" }),
          });
        }}
        onImageDraftRelease={(previewUrl) => {
          // 只把“编辑器实例已不再引用”交给图片模块；是否回收还要看编辑器草稿与 md-blockkit 回调。
          image.markEditorReleased(previewUrl);
        }}
        retryEdit={mediaRetryPath !== null}
      />
    );

  return (
    <>
      <Shell
        railSections={
          <>
            <IconButton className="shell__section" label="笔记目录" aria-pressed={!showOutline} onClick={() => setShowOutline(false)}>
              <Icon name="library" size={16} />
            </IconButton>
            <IconButton className="shell__section" label="章节目录" aria-pressed={showOutline} onClick={() => setShowOutline(true)}>
              <Icon name="outline" size={17} />
            </IconButton>
          </>
        }
        railFooter={
          <>
            <IconButton
              id="command-trigger"
              className="shell__command"
              label="命令面板"
              onClick={() => setPaletteOpen(true)}
            >
              <Icon name="search" size={17} />
            </IconButton>
            <SettingsButton onClick={() => settings.open()} />
          </>
        }
        topbar={topbar}
        sidebar={
          <>
            <div className="shell__panel" hidden={showOutline}>
              <Library
                view={libraryView}
                allRows={allRows}
                rows={visibleRows}
                folders={libraryTree.folders}
                tree={treeMode}
                collapsed={libraryTree.collapsed}
                reveal={libraryTree.reveal}
                visible={!showOutline}
                selection={selection}
                renaming={renamingView}
                menuOpener={libraryMenuOpener}
                search={<SearchField store={search} />}
                tags={<TagFilter store={tagFilter} candidates={allTagCandidates} />}
                activeKey={activeKey}
                coverUrl={image.coverUrl}
                onOpen={(target) => openNote(target, "open")}
                onCreate={openCreateFromSelection}
                onCreateFolder={openFolderFromSelection}
                onRefreshOrder={() => library.refreshOrder()}
                onToggleFolder={(path) => library.toggle(path)}
                onCollapseAll={() => library.collapseAll()}
                onExpandAll={() => library.expandAll()}
                emptyRecovery={emptyRecovery}
                onMenuAction={handleLibraryMenuAction}
                busy={directoryBusy}
                canPaste={clipboardAvailable(clipboardState, api.gen())}
                cutKeys={cutKeys}
                onDropTransfer={requestDropTransfer}
                onRetry={() => void library.load()}
              />
            </div>
            <Outline key={api.gen()} source={viewport} visible={showOutline} tabs={tabKeys} />
          </>
        }
        main={main}
      />
      <SaveFailureDialog store={autosave} />
      <ClosePromptDialog store={autosave} />
      <NoteDialog
        store={form}
        coverUrl={image.coverUrl}
        tagCandidates={tagCandidateNames}
        locations={locationOptions}
        onCreated={(note) => {
          const target = targetOfNote(note);
          editor.setMode("edit");
          openNote(target, "open");
          setFocusEditorKey(noteKey(target));
        }}
        onEdited={(note, previous) => {
          const next = targetOfNote(note);
          if (previous.id !== next.id || previous.path !== next.path) {
            migrateTargetPath(previous, next, { workspace, editor, autosave, image });
          } else {
            autosave.retarget(next);
          }
        }}
        onClosed={handleNoteDialogClosed}
      />
      <NewFolderDialog
        store={folderDialog}
        folders={libraryTree.folders}
        onCreated={handleFolderCreated}
      />
      <FolderPicker
        store={folderPicker}
        onConfirm={handlePickerConfirm}
        onCancel={scheduleDirectoryFocus}
        onFolderCreated={(path) => {
          if (sessionRef.current === session && api.gen() > 0 && path !== "") {
            void library.refreshFolders();
          }
        }}
      />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        commands={paletteCommands}
        notes={paletteNotes}
        onRunCommand={runPaletteCommand}
        onOpenNote={(key) => {
          const target = paletteTargets.get(key);
          if (target !== undefined) {
            openNote(target, "open");
          }
        }}
      />
      <SettingsDialog
        store={settings}
        fonts={fonts}
        appearance={appearance}
        rootPath={screen.root}
        pendingRecovery={
          !screen.pendingKnown ||
          screen.pending.length > 0 ||
          screen.refreshError !== null ? (
            <PendingRecoveryPanel
              pending={screen.pending}
              pendingKnown={screen.pendingKnown}
              retrying={screen.retrying}
              errors={screen.errors}
              refreshError={screen.refreshError}
              onRetry={(path) => void boot.retryPending(path)}
            />
          ) : null
        }
      />
      <ConfirmDialog
        open={deleting !== null}
        title="删除这篇笔记？"
        description={deleting === null ? undefined : `《${deletingTitle}》会进系统回收站，还能还原。`}
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onConfirm={() => void confirmDelete()}
        onCancel={() => {
          if (deleting !== null) {
            captureDeleteFocus(deleting, null);
          }
          setDeleting(null);
        }}
        returnFocus={() => true}
        onClosed={() => handleDeleteDialogClosed("confirm")}
      />
      <ConfirmDialog
        open={deletingNotes !== null}
        title={deletingNotes === null ? "" : `删除 ${deletingNotes.length} 篇笔记？`}
        description={
          deletingNotes === null
            ? undefined
            : "这些笔记会进系统回收站，还能还原。"
        }
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onConfirm={() => void confirmDeleteNotes()}
        onCancel={() => {
          if (!directoryBusyRef.current) {
            if (deletingNotes !== null) {
              captureDeleteFocus(null, deletingNotes);
            }
            setDeletingNotes(null);
          }
        }}
        returnFocus={() => true}
        onClosed={() => handleDeleteDialogClosed("confirm")}
      />
      <ConfirmDialog
        open={folderDelete !== null}
        title={folderPrompt === null ? "" : folderPrompt.title}
        description={folderPrompt === null ? undefined : folderPrompt.description}
        details={
          folderPrompt === null ? undefined : <ConfirmSummary sections={folderPrompt.details} />
        }
        confirmLabel={folderPrompt === null ? "移入回收站" : folderPrompt.confirmLabel}
        cancelLabel="取消"
        danger
        onConfirm={() => void confirmFolderDelete()}
        onCancel={cancelFolderDelete}
        returnFocus={() => true}
        onClosed={() => handleDeleteDialogClosed("confirm")}
      />
      <ConfirmDialog
        open={transferPrompt !== null}
        title={transferPromptText === null ? "" : transferPromptText.title}
        description={
          transferPromptText === null ? undefined : transferPromptText.description
        }
        details={
          transferPromptText === null ? undefined : (
            <ConfirmSummary sections={transferPromptText.details} />
          )
        }
        confirmLabel={transferPromptText === null ? "移动" : transferPromptText.confirmLabel}
        cancelLabel="取消"
        onConfirm={confirmTransfer}
        onCancel={cancelTransferPrompt}
        returnFocus={() => true}
        onClosed={restoreDirectoryFocusIfAllowed}
      />
      <ConfirmDialog
        open={blockingNotice !== null}
        title={blockingNotice?.title ?? ""}
        description={blockingNotice?.message}
        confirmLabel="知道了"
        onConfirm={() => setBlockingNotice(null)}
        onCancel={() => setBlockingNotice(null)}
        returnFocus={handleBlockingDialogReturnFocus}
        onClosed={() => handleDeleteDialogClosed("blocking")}
      />
      <ToastHost store={toast} />
    </>
  );
}
