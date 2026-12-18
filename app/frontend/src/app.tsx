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
import { migrateTargetPath, startExternalChanges } from "./app-events.ts";
import { startImageCleanup, uploadImageDraft } from "./app-images.ts";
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
import { BootScreen, PendingRecoveryPanel } from "./features/boot/index.ts";
import { Outline } from "./features/outline/index.ts";
import { createViewport, EditorPane, ReadingToggle, WordCount, focusEditorArea, leaveEditor } from "./features/editor/index.ts";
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
import { noteKey, targetOfNote } from "./shared/target.ts";
import type { NoteRef, NoteTarget } from "./shared/types.ts";
import { ConfirmDialog, Icon, IconButton } from "./ui-kit/index.ts";

/** 组合根：跨模块的编排在这里；纯逻辑拆到同层 app-*.ts，只由这里调用。 */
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

  const { api, library, search, tagFilter, form, editor, image, workspace, autosave } = session;
  /** 正在等确认删除的目标快照；null 时不弹确认框。 */
  const [deleting, setDeleting] = useState<NoteTarget | null>(null);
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
          if (sessionRef.current === session && session.api.gen() > 0) {
            setDeleting(target);
          }
        },
      }),
    [session, reportSessionFailure],
  );

  const screen = useSyncExternalStore(boot.subscribe, boot.get, boot.get);
  const { theme } = useSyncExternalStore(appearance.subscribe, appearance.get, appearance.get);
  const libraryView = useSyncExternalStore(library.subscribe, library.get, library.get);
  const query = useSyncExternalStore(search.subscribe, search.get, search.get);
  const activeTag = useSyncExternalStore(tagFilter.subscribe, tagFilter.get, tagFilter.get);
  const space = useSyncExternalStore(workspace.subscribe, workspace.get, workspace.get);
  const [showOutline, setShowOutline] = useState(false);
  const [viewport] = useState(createViewport);
  const tabKeys = useMemo(() => space.tabs.map((tab) => noteKey(tab)), [space.tabs]);
  useLayoutEffect(() => viewport.retain(new Set()), [session, viewport]);
  useEffect(() => viewport.retain(new Set(tabKeys)), [viewport, tabKeys]);
  const imageDrafts = useSyncExternalStore(image.subscribe, image.drafts, image.drafts);

  const globalCommands = useMemo(
    () =>
      createGlobalCommands({
        openCreate: () => {
          if (libraryView.status === "ready") {
            form.openCreate();
          }
        },
        saveNow: (key) => autosave.saveNow(key),
        refreshOrder: () => library.refreshOrder(),
        openSettings: () => settings.open(),
      }),
    [libraryView.status, form, autosave, library, settings],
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

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // 换库/解绑后旧会话的确认框与焦点请求都属于旧目标，不能带进新会话。
  useEffect(() => {
    setDeleting(null);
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
        editor.setBody(ref, image.toDisplay(note.body));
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
  // 无结果空态唯一恢复按钮：先清搜索（保留标签），清完仍为空再显示查看全部。
  const emptyRecovery =
    query !== ""
      ? { label: "清空搜索", onClick: () => search.set("") }
      : activeTag !== null
        ? { label: "查看全部", onClick: () => tagFilter.set(null) }
        : undefined;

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

  const openNote = (target: NoteTarget, mode: "open" | "activate"): void => {
    prepareBody(target);
    leaveEditor();
    if (mode === "open") {
      workspace.open({ id: target.id, path: target.path });
    } else {
      workspace.activate(noteKey(target));
    }
  };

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

  async function handleNoteMenu(target: NoteTarget, x: number, y: number): Promise<void> {
    await openNoteMenuAction(target, x, y, {
      api,
      actions: {
        run: async (actionId, context) => {
          if (sessionRef.current !== session || api.gen() === 0) {
            return false;
          }
          return noteActions.table.run(actionId, context);
        },
      },
      reportFailure: reportSessionFailure,
    });
  }

  function handleNoteAction(actionId: string, target: NoteTarget): void {
    void noteActions.table.run(actionId, { target });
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
    setDeleting(null);
    await removeNote(target, {
      api,
      autosave,
      editor,
      image,
      workspace,
      leaveEditor,
      prepareBody,
      reportFailure: reportSessionFailure,
    });
  }

  const deletingNote = deleting === null ? undefined : api.cache.getTarget(deleting);
  const deletingTitle =
    deletingNote === undefined || deletingNote.title.trim() === ""
      ? "没有标题"
      : deletingNote.title.trim();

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
        onCreate={libraryView.status === "ready" ? openCreate : undefined}
        trailing={
          <>
            <ReadingToggle store={editor} />
            <SaveButton store={autosave} noteId={activeKey} />
            <SaveStatus store={autosave} noteId={activeKey} />
            <WordCount store={editor} note={space.active} />
          </>
        }
      />
    ) : undefined;

  const main =
    activeNote === undefined ? (
      <MainEmpty onCreate={libraryView.status === "ready" ? openCreate : undefined} />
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
                search={<SearchField store={search} />}
                tags={<TagFilter store={tagFilter} candidates={allTagCandidates} />}
                activeKey={activeKey}
                coverUrl={image.coverUrl}
                onOpen={(target) => openNote(target, "open")}
                onCreate={openCreate}
                onRefreshOrder={() => library.refreshOrder()}
                emptyRecovery={emptyRecovery}
                noteActions={noteActions.items}
                onAction={handleNoteAction}
                onNoteMenu={(target, x, y) => void handleNoteMenu(target, x, y)}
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
