import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createApi } from "./api/index.ts";
import { startExternalChanges } from "./app-events.ts";
import {
  ClosePromptDialog,
  SaveFailureDialog,
  SaveStatus,
  createAutosaveStore,
  installCloseAsk,
  installFlush,
} from "./features/autosave/index.ts";
import { BootScreen, createBootStore } from "./features/boot/index.ts";
import { EditorPane, WordCount, createEditorStore, leaveEditor } from "./features/editor/index.ts";
import { NoteDialog, createFormStore } from "./features/form/index.ts";
import { createImageStore } from "./features/image/index.ts";
import { Library, createLibraryStore, noteMenuAction } from "./features/library/index.ts";
import { SearchField, createSearchStore, matches } from "./features/search/index.ts";
import {
  SettingsButton,
  SettingsDialog,
  createSettingsStore,
  createThemeStore,
} from "./features/settings/index.ts";
import type { WorkspaceActionResult } from "./features/settings/index.ts";
import { MainEmpty, Shell } from "./features/shell/index.ts";
import { TagFilter, createTagFilterStore, matchesTag } from "./features/tag-filter/index.ts";
import { TabBar, createWorkspaceStore } from "./features/workspace/index.ts";
import type { TabItem } from "./features/workspace/index.ts";
import { messageOf } from "./shared/errors.ts";
import { ConfirmDialog, Toast } from "./ui-kit/index.ts";

/** 一个工作区的全部前端状态；换库/解绑时整组换新，旧的缓存与在途请求不再被新库看见。 */
function createSession() {
  const api = createApi();
  const library = createLibraryStore(api.cache);
  const search = createSearchStore();
  const tagFilter = createTagFilterStore();
  const form = createFormStore(api.create, api.updateMeta);
  const editor = createEditorStore(api.cache);
  const image = createImageStore({ saveImage: api.saveImage });
  const workspace = createWorkspaceStore();
  const autosave = createAutosaveStore({
    save: api.saveBody,
    // 落到磁盘的正文总是相对路径：上传没完成时 toDisk 给 null，自动保存就等一等。
    draftOf: (id) => image.toDisk(editor.bodyOf(id)),
    blockedReasonOf: (id) => image.blockedReason(editor.bodyOf(id)),
    savedOf: (id) => api.cache.getById(id)?.body,
    titleOf: (id) => api.cache.getById(id)?.title ?? "这篇笔记",
  });
  return { api, library, search, tagFilter, form, editor, image, workspace, autosave };
}

/** 跨工作区保留的控制面：启动状态、用户级主题与设置弹窗。 */
function createControl() {
  const api = createApi();
  return {
    api,
    boot: createBootStore({ bootState: api.bootState, pickRoot: api.pickRoot }),
    theme: createThemeStore({ getSettings: api.getSettings, updateSettings: api.updateSettings }),
  };
}

const FLUSH_FAILED_MESSAGE = "还有内容没保存好，先存好再试。";

/** 组合根：跨模块的编排在这里与 app-events.ts。 */
export function App() {
  const [control] = useState(createControl);
  const { boot, theme: themeStore } = control;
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
      changeWorkspace: () => changeWorkspaceRef.current(),
      unbindWorkspace: () => unbindWorkspaceRef.current(),
    }),
  );

  const { api, library, search, tagFilter, form, editor, image, workspace, autosave } = session;
  /** 正在等确认删除的那篇；null 时不弹确认框。 */
  const [deleting, setDeleting] = useState<string | null>(null);
  /** 复制或删除失败的一句话提示；没有 toast 模块，用只有一个按钮的确认框。 */
  const [notice, setNotice] = useState<{ title: string; message: string } | null>(null);
  /** 启动恢复回滚过的轻提示；只由一次性消费的恢复信号触发。 */
  const [toast, setToast] = useState<string | null>(null);
  const dismissToast = useCallback(() => setToast(null), []);

  const screen = useSyncExternalStore(boot.subscribe, boot.get, boot.get);
  const libraryView = useSyncExternalStore(library.subscribe, library.get, library.get);
  const query = useSyncExternalStore(search.subscribe, search.get, search.get);
  const activeTag = useSyncExternalStore(tagFilter.subscribe, tagFilter.get, tagFilter.get);
  const space = useSyncExternalStore(workspace.subscribe, workspace.get, workspace.get);
  const imageDrafts = useSyncExternalStore(image.subscribe, image.drafts, image.drafts);

  useEffect(() => {
    sessionRef.current = session;
  }, [session]);

  // 主题是用户级偏好：尽快读并应用，不等启动选夹结束。
  useEffect(() => {
    void themeStore.load();
  }, [themeStore]);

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
      setToast("上次没做完的操作已撤回。");
    }
  }, [boot, screen]);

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
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") {
        return;
      }
      if (settings.get().open) {
        return;
      }
      const target = event.target;
      if (target instanceof Element && target.closest(".block-editor") !== null) {
        return;
      }
      event.preventDefault();
      if (autosave.failure() === null && space.activeId !== null) {
        autosave.saveNow(space.activeId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [autosave, settings, space.activeId]);

  const changeWorkspace = useCallback(async (): Promise<WorkspaceActionResult> => {
    const current = sessionRef.current;
    let saved: boolean;
    try {
      saved = await current.autosave.flush();
    } catch {
      saved = false;
    }
    if (!saved) {
      return {
        status: "failed",
        message: current.autosave.failure()?.message ?? FLUSH_FAILED_MESSAGE,
      };
    }
    const outcome = await current.api.pickRoot();
    if (!outcome.ok) {
      return { status: "failed", message: outcome.message };
    }
    if (outcome.data === null) {
      return { status: "cancelled" };
    }
    current.autosave.dispose();
    current.image.dispose();
    setSession(createSession());
    boot.setRoot(outcome.data.path, outcome.data.recovered === true);
    return { status: "done" };
  }, [boot]);

  const unbindWorkspace = useCallback(async (): Promise<WorkspaceActionResult> => {
    const current = sessionRef.current;
    let saved: boolean;
    try {
      saved = await current.autosave.flush();
    } catch {
      saved = false;
    }
    if (!saved) {
      return {
        status: "failed",
        message: current.autosave.failure()?.message ?? FLUSH_FAILED_MESSAGE,
      };
    }
    const outcome = await current.api.unbindRoot();
    if (!outcome.ok) {
      return { status: "failed", message: outcome.message };
    }
    current.autosave.dispose();
    current.image.dispose();
    setSession(createSession());
    boot.clearRoot();
    return { status: "done" };
  }, [boot]);

  useEffect(() => {
    changeWorkspaceRef.current = changeWorkspace;
    unbindWorkspaceRef.current = unbindWorkspace;
  }, [changeWorkspace, unbindWorkspace]);

  const allRows = libraryView.status === "ready" ? libraryView.rows : [];
  const allTagCandidates = api.cache.tagCandidates();
  const tagCandidateNames = allTagCandidates.map((candidate) => candidate.tag);
  const visibleRows = allRows.filter((row) => matches(row, query) && matchesTag(row, activeTag));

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
        <Toast message={toast} onDismiss={dismissToast} />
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

  async function duplicateNote(id: string): Promise<void> {
    const outcome = await api.duplicate(id);
    if (!outcome.ok) {
      setNotice({ title: "没能复制这一页", message: outcome.message });
    }
  }

  async function confirmDelete(): Promise<void> {
    const id = deleting;
    if (id === null) {
      return;
    }
    setDeleting(null);
    const outcome = await api.remove(id);
    if (!outcome.ok) {
      setNotice({ title: "没能删掉这一页", message: outcome.message });
      return;
    }
    // 删完先让自动保存与编辑器忘掉这篇，定时器才不会再拿草稿去发 SaveBody。
    autosave.forget(id);
    editor.forget(id);
    leaveEditor();
    workspace.close(id);
    const next = workspace.get().activeId;
    if (next !== null) {
      prepareBody(next);
    }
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
              setNotice({ title: "图片没能存进文件夹", message: reason });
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
        railFooter={<SettingsButton onClick={() => settings.open()} />}
        topbar={topbar}
        sidebar={
          <Library
            view={libraryView}
            rows={visibleRows}
            search={<SearchField store={search} />}
            tags={<TagFilter store={tagFilter} candidates={allTagCandidates} />}
            activeId={space.activeId}
            coverUrl={image.coverUrl}
            onOpen={(id) => openNote(id, "open")}
            onEdit={(id) => {
              const note = api.cache.getById(id);
              if (note !== undefined) {
                form.open(note);
              }
            }}
            onCreate={openCreate}
            onDuplicate={(id) => void duplicateNote(id)}
            onDelete={(id) => setDeleting(id)}
            onNoteMenu={async (id, x, y) => {
              const outcome = await api.openNoteMenu(id, x, y);
              return outcome.ok ? noteMenuAction(outcome.data) : null;
            }}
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
        onCreated={(note) => openNote(note.id, "open")}
      />
      <SettingsDialog store={settings} theme={themeStore} rootPath={screen.root} />
      {deleting === null ? null : (
        <ConfirmDialog
          open
          title="删除这篇笔记？"
          description={`《${deletingTitle}》会进系统回收站，还能还原。`}
          confirmLabel="删除"
          cancelLabel="取消"
          danger
          onConfirm={() => void confirmDelete()}
          onCancel={() => setDeleting(null)}
        />
      )}
      <ConfirmDialog
        open={notice !== null}
        title={notice?.title ?? ""}
        description={notice?.message}
        confirmLabel="知道了"
        onConfirm={() => setNotice(null)}
        onCancel={() => setNotice(null)}
      />
      <Toast message={toast} onDismiss={dismissToast} />
    </>
  );
}
