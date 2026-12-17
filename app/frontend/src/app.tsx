import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  buildPaletteCommands,
  createGlobalCommands,
  createNoteActions,
  openNoteMenuAction,
  removeNote,
} from "./app-actions.ts";
import { restoreDialogFocus } from "./app-focus.ts";
import { startExternalChanges } from "./app-events.ts";
import {
  changeWorkspace as runChangeWorkspace,
  createControl,
  createSession,
  unbindWorkspace as runUnbindWorkspace,
} from "./app-session.ts";
import { installSaveShortcut } from "./app-shortcuts.ts";
import {
  ClosePromptDialog,
  SaveButton,
  SaveFailureDialog,
  SaveStatus,
  installCloseAsk,
  installFlush,
} from "./features/autosave/index.ts";
import { BootScreen } from "./features/boot/index.ts";
import { EditorPane, ReadingToggle, WordCount, focusEditorArea, leaveEditor } from "./features/editor/index.ts";
import { NoteDialog } from "./features/form/index.ts";
import type { NoteDialogClosed } from "./features/form/index.ts";
import { Library } from "./features/library/index.ts";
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
  createToastStore,
  failureFeedback,
} from "./features/shell/index.ts";
import { TagFilter, matchesTag } from "./features/tag-filter/index.ts";
import { TabBar } from "./features/workspace/index.ts";
import type { TabItem } from "./features/workspace/index.ts";
import type { Failed } from "./shared/call.ts";
import { messageOf } from "./shared/errors.ts";
import { ConfirmDialog, Icon, IconButton } from "./ui-kit/index.ts";

/** 组合根：跨模块的编排在这里；纯逻辑拆到同层 app-*.ts，只由这里调用。 */
export function App() {
  const [control] = useState(createControl);
  const { boot, appearance } = control;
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

  const { api, library, search, tagFilter, form, editor, image, workspace, autosave } = session;
  /** 正在等确认删除的那篇；null 时不弹确认框。 */
  const [deleting, setDeleting] = useState<string | null>(null);
  /** 只有必须停下处理的失败（2008）才留在确认框里。 */
  const [blockingNotice, setBlockingNotice] = useState<{ title: string; message: string } | null>(
    null,
  );
  /** 一次性结果的轻提示队列；宿主由 shell 统一挂载。 */
  const [toast] = useState(createToastStore);
  /** 新建成功后要把焦点交给编辑器的那篇；空串/null 表示没有待处理的焦点请求。 */
  const [focusEditorId, setFocusEditorId] = useState<string | null>(null);
  /** 命令面板开关；命令与笔记分别由下面的根层编排提供。 */
  const [paletteOpen, setPaletteOpen] = useState(false);

  const reportFailure = useCallback(
    (title: string, failure: Failed): void => {
      const feedback = failureFeedback(title, failure);
      if (feedback.carrier === "dialog") {
        setBlockingNotice({ title: feedback.title, message: feedback.message });
        return;
      }
      toast.show(feedback.message, { tone: "danger" });
    },
    [toast],
  );

  const handleNoteDialogClosed = useCallback((closed: NoteDialogClosed): void => {
    restoreDialogFocus(closed);
  }, []);

  const noteActions = useMemo(
    () =>
      createNoteActions({
        api: session.api,
        form: session.form,
        reportFailure,
        requestDelete: setDeleting,
      }),
    [session, reportFailure],
  );

  const screen = useSyncExternalStore(boot.subscribe, boot.get, boot.get);
  const libraryView = useSyncExternalStore(library.subscribe, library.get, library.get);
  const query = useSyncExternalStore(search.subscribe, search.get, search.get);
  const activeTag = useSyncExternalStore(tagFilter.subscribe, tagFilter.get, tagFilter.get);
  const space = useSyncExternalStore(workspace.subscribe, workspace.get, workspace.get);
  const imageDrafts = useSyncExternalStore(image.subscribe, image.drafts, image.drafts);

  const globalCommands = useMemo(
    () =>
      createGlobalCommands({
        openCreate: () => {
          if (libraryView.status === "ready") {
            form.openCreate();
          }
        },
        saveNow: (id) => autosave.saveNow(id),
        refreshOrder: () => library.refreshOrder(),
        openSettings: () => settings.open(),
      }),
    [libraryView.status, form, autosave, library, settings],
  );

  const paletteCommands = useMemo(
    () =>
      buildPaletteCommands({
        noteActions: noteActions.table,
        globalCommands: globalCommands.table,
        activeNoteId: space.activeId,
      }),
    [noteActions, globalCommands, space.activeId],
  );

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // 外观偏好（主题与代码块展示）是用户级的：尽快读并应用，不等启动选夹结束。
  useEffect(() => {
    void appearance.load();
  }, [appearance]);

  useEffect(() => {
    void boot.load();
  }, [boot]);

  const rootPath = screen.status === "ready" ? screen.root : null;

  // 进库之后才读整库；目录自己订阅副本，载入失败只影响侧栏。换库会换新 session。
  useEffect(() => {
    if (rootPath !== null) {
      void library.load();
    }
  }, [rootPath, library]);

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

  /**
   * 第一次打开时把磁盘正文换成显示格式（相对图片地址换协议地址）；
   * 已经有草稿就保留，别把用户没存的正文盖掉。
   */
  const prepareBody = useCallback(
    (id: string): void => {
      if (editor.hasDraft(id)) {
        return;
      }
      const note = api.cache.getById(id);
      if (note !== undefined) {
        editor.setBody(id, image.toDisplay(note.body));
      }
    },
    [api, editor, image],
  );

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
      }),
    [api, autosave, editor, image, prepareBody, workspace],
  );

  // 后端 OnClose 在关窗前调 window.__flush；页面只负责把没保存的写一遍。
  // 换库会换 autosave，布局阶段同步替换钩子，避免旧 hook 把旧正文发到新库。
  useLayoutEffect(() => installFlush(autosave), [autosave]);

  // 没存完时后端再调 window.__closeAsk，等用户在页面里选。
  useLayoutEffect(() => installCloseAsk(autosave), [autosave]);

  // 编辑器只有自己聚焦时才收到 Ctrl+S；焦点在目录或页签上也要能存，且别让 WebView 弹保存页。
  useEffect(
    () =>
      installSaveShortcut({
        autosave,
        settings,
        activeId: space.activeId,
      }),
    [autosave, settings, space.activeId],
  );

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

  const allRows = libraryView.status === "ready" ? libraryView.rows : [];
  const allTagCandidates = api.cache.tagCandidates();
  const tagCandidateNames = allTagCandidates.map((candidate) => candidate.tag);
  const matchedRows = allRows.filter((row) => matches(row, query) && matchesTag(row, activeTag));
  const visibleRows = orderRows(matchedRows, query);
  const paletteNotes = allRows.map((row) => ({ id: row.id, title: row.title }));
  // 无结果空态唯一恢复按钮：先清搜索（保留标签），清完仍为空再显示查看全部。
  const emptyRecovery =
    query !== ""
      ? { label: "清空搜索", onClick: () => search.set("") }
      : activeTag !== null
        ? { label: "查看全部", onClick: () => tagFilter.set(null) }
        : undefined;

  // 没有打开的页签时回到编辑态；切页签保持当前模式，换库会建新 session 默认也是 edit。
  useEffect(() => {
    if (space.activeId === null) {
      editor.setMode("edit");
    }
  }, [editor, space.activeId]);

  // 新建成功后焦点交给编辑器；等新页签的编辑器挂载并完成一帧布局再聚焦。
  useEffect(() => {
    if (focusEditorId === null || space.activeId !== focusEditorId) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusEditorArea();
      setFocusEditorId(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusEditorId, space.activeId]);

  if (screen.status !== "ready") {
    return (
      <>
        <BootScreen
          screen={screen}
          onPick={() => void boot.pick()}
          onRetry={() => void boot.retry()}
        />
        {/* 关窗握手在启动页也会走，确认框不能等进库后才挂。 */}
        <ClosePromptDialog store={autosave} />
        <ToastHost store={toast} />
      </>
    );
  }

  // 目录没载入好时不开新建：Create 与 List 的索引发布可能互相盖掉。
  const openCreate = () => {
    if (libraryView.status === "ready") {
      form.openCreate();
    }
  };

  const openNote = (id: string, mode: "open" | "activate"): void => {
    prepareBody(id);
    leaveEditor();
    if (mode === "open") {
      workspace.open(id);
    } else {
      workspace.activate(id);
    }
  };

  async function handleNoteMenu(id: string, x: number, y: number): Promise<void> {
    await openNoteMenuAction(id, x, y, {
      api,
      actions: noteActions.table,
      reportFailure,
    });
  }

  function handleNoteAction(actionId: string, noteId: string): void {
    void noteActions.table.run(actionId, { noteId });
  }

  function runPaletteCommand(id: string): void {
    const command = paletteCommands.find((entry) => entry.id === id);
    if (command !== undefined) {
      void command.run();
    }
  }

  async function confirmDelete(): Promise<void> {
    const id = deleting;
    if (id === null) {
      return;
    }
    setDeleting(null);
    await removeNote(id, {
      api,
      autosave,
      editor,
      workspace,
      leaveEditor,
      prepareBody,
      reportFailure,
    });
  }

  const deletingNote = deleting === null ? undefined : api.cache.getById(deleting);
  const deletingTitle =
    deletingNote === undefined || deletingNote.title.trim() === ""
      ? "没有标题"
      : deletingNote.title.trim();

  const activeNote = space.activeId === null ? undefined : api.cache.getById(space.activeId);
  const tabItems: TabItem[] = [];
  for (const id of space.tabs) {
    const note = api.cache.getById(id);
    if (note !== undefined) {
      tabItems.push({ id, title: note.title, cover: note.cover });
    }
  }

  const topbar =
    tabItems.length > 0 && space.activeId !== null ? (
      <TabBar
        items={tabItems}
        activeId={space.activeId}
        coverUrl={image.coverUrl}
        onActivate={(id) => openNote(id, "activate")}
        onClose={(id) => {
          leaveEditor();
          workspace.close(id);
          const next = workspace.get().activeId;
          if (next !== null) {
            prepareBody(next);
          }
        }}
        statusOf={(id) => autosave.phaseOf(id)}
        subscribeStatus={autosave.subscribe}
        onCreate={libraryView.status === "ready" ? openCreate : undefined}
        trailing={
          <>
            <ReadingToggle store={editor} />
            <SaveButton store={autosave} noteId={space.activeId} />
            <SaveStatus store={autosave} noteId={space.activeId} />
            <WordCount store={editor} noteId={space.activeId} />
          </>
        }
      />
    ) : undefined;

  const main =
    activeNote === undefined ? (
      <MainEmpty onCreate={libraryView.status === "ready" ? openCreate : undefined} />
    ) : (
      <EditorPane
        store={editor}
        note={activeNote}
        onEdit={(id, body) => {
          editor.setBody(id, body);
          autosave.touch(id);
        }}
        onSaveShortcut={() => autosave.saveNow(activeNote.id)}
        imageDrafts={imageDrafts}
        onImageDraftCreate={(draft) => {
          // 插入图片时编辑器已经换了 blob 预览：先把这篇的 id 定住，切走也不能存错文件。
          const id = activeNote.id;
          void image.upload(id, draft).then(() => {
            autosave.touch(id);
            const reason = image.blockedReason(editor.bodyOf(id));
            if (reason !== null) {
              toast.show(`图片没能存进文件夹：${reason}`, { tone: "danger" });
            }
          });
        }}
        onImageDraftRelease={(previewUrl) => {
          // 编辑器只认当前 value；切页签后别的篇还在用自己的草稿正文，地址要等宿主确认没人用再回收。
          if (!editor.usesImage(previewUrl)) {
            image.release(previewUrl);
          }
        }}
      />
    );

  return (
    <>
      <Shell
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
          <Library
            view={libraryView}
            allRows={allRows}
            rows={visibleRows}
            search={<SearchField store={search} />}
            tags={<TagFilter store={tagFilter} candidates={allTagCandidates} />}
            activeId={space.activeId}
            coverUrl={image.coverUrl}
            onOpen={(id) => openNote(id, "open")}
            onCreate={openCreate}
            onRefreshOrder={() => library.refreshOrder()}
            emptyRecovery={emptyRecovery}
            noteActions={noteActions.items}
            onAction={handleNoteAction}
            onNoteMenu={(id, x, y) => void handleNoteMenu(id, x, y)}
            onRetry={() => void library.load()}
          />
        }
        main={main}
      />
      <SaveFailureDialog store={autosave} />
      <ClosePromptDialog store={autosave} />
      <NoteDialog
        store={form}
        coverUrl={image.coverUrl}
        tagCandidates={tagCandidateNames}
        onCreated={(note) => {
          editor.setMode("edit");
          openNote(note.id, "open");
          setFocusEditorId(note.id);
        }}
        onClosed={handleNoteDialogClosed}
      />
      <CommandPalette
        open={paletteOpen}
        onOpenChange={setPaletteOpen}
        commands={paletteCommands}
        notes={paletteNotes}
        onRunCommand={runPaletteCommand}
        onOpenNote={(id) => openNote(id, "open")}
      />
      <SettingsDialog store={settings} appearance={appearance} rootPath={screen.root} />
      <ConfirmDialog
        open={deleting !== null}
        title="删除这篇笔记？"
        description={deleting === null ? undefined : `《${deletingTitle}》会进系统回收站，还能还原。`}
        confirmLabel="删除"
        cancelLabel="取消"
        danger
        onConfirm={() => void confirmDelete()}
        onCancel={() => setDeleting(null)}
      />
      <ConfirmDialog
        open={blockingNotice !== null}
        title={blockingNotice?.title ?? ""}
        description={blockingNotice?.message}
        confirmLabel="知道了"
        onConfirm={() => setBlockingNotice(null)}
        onCancel={() => setBlockingNotice(null)}
      />
      <ToastHost store={toast} />
    </>
  );
}
