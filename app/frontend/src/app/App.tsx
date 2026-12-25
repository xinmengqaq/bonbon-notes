import { runLibraryMenuAction } from "./actions/index.ts";
import { migrateTargetPath } from "./events.ts";
import { uploadImageDraft } from "./images.ts";
import { ClosePromptDialog, SaveButton, SaveFailureDialog, SaveStatus } from "../features/autosave/index.ts";
import { BootScreen, PendingRecoveryPanel } from "../features/boot/index.ts";
import { Outline } from "../features/outline/index.ts";
import { EditorPane, ReadingToggle, WordCount, leaveEditor } from "../features/editor/index.ts";
import { NoteDialog } from "../features/form/index.ts";
import {
  FolderPicker, Library, NewFolderDialog, clipboardAvailable, deletePromptOf,
  transferPromptOf,
} from "../features/library/index.ts";
import type { FolderRenameView, LibraryMenuActionId, LibraryMenuTarget } from "../features/library/index.ts";
import { CommandPalette, SearchField } from "../features/search/index.ts";
import { SettingsButton, SettingsDialog, UpdateNotice } from "../features/settings/index.ts";
import { Projects } from "../features/projects/index.ts";
import { MainEmpty, Shell, ToastHost, WindowControls } from "../features/shell/index.ts";
import { TagFilter } from "../features/tag-filter/index.ts";
import { TabBar } from "../features/workspace/index.ts";
import type { TabItem } from "../features/workspace/index.ts";
import { noteKey, targetOfNote } from "../shared/target.ts";
import { ConfirmDialog, ConfirmSummary, Icon, IconButton } from "../ui-kit/index.ts";
import { useAppState } from "./flows/useAppState.ts";
import { useWorkspace } from "./flows/useWorkspace.ts";
import { useDeleteFlow } from "./flows/useDeleteFlow.ts";
import { useDirectoryFocus } from "./flows/useDirectoryFocus.ts";
import { useClipboard } from "./flows/useClipboard.ts";
import { useTransferFlow } from "./flows/useTransferFlow.ts";
import { useFolderRename } from "./flows/useFolderRename.ts";
import { useSessionEffects } from "./flows/useSessionEffects.ts";

export function App() {
  const state = useAppState();
  const view = useWorkspace(state);
  const deletion = useDeleteFlow(state, view);
  const focus = useDirectoryFocus(state, view);
  const clip = useClipboard(state, focus);
  const transfer = useTransferFlow(state, view, focus);
  const rename = useFolderRename(state, focus);
  const effects = useSessionEffects(state, view, deletion, focus, clip, rename);

  const {
    boot, appearance, fonts, projects, projectState, session, sessionRef, settings, api,
    library, selection, search, tagFilter, form, folderDialog, folderPicker, editor, image,
    workspace, autosave, clipboardState, cutKeys, deleting, setDeleting, deletingNotes,
    setDeletingNotes, folderDelete, folderRename, transferPrompt, directoryBusy,
    directoryBusyRef, blockingNotice, setBlockingNotice, toast, setFocusEditorKey, paletteOpen,
    setPaletteOpen, mediaRetryPath, reportSessionFailure,
  } = state;
  const {
    handleNoteDialogClosed, noteActions, screen, theme, libraryView, libraryTree, space,
    showOutline, setShowOutline, viewport, tabKeys, imageDrafts, locationOptions, openCreateAt,
    openFolderDialogAt, openCreateFromSelection, openFolderFromSelection, handleFolderCreated,
    DocumentEditor, activeKey, activeCacheNote, paletteCommands, allRows, allTagCandidates, tagCandidateNames,
    visibleRows, treeMode, paletteTargets, paletteNotes, libraryMenuOpener, emptyRecovery,
    rootPath, rootGen, prepareBody, openNote, editorWidth, selectEditorWidth,
  } = view;
  const {
    captureDeleteFocus, handleDeleteDialogClosed, handleBlockingDialogReturnFocus,
    requestDeleteSelection, confirmDelete, confirmDeleteNotes, confirmFolderDelete,
    cancelFolderDelete,
  } = deletion;
  const { restoreDirectoryFocusIfAllowed, scheduleDirectoryFocus } = focus;
  const { copySelectionToClipboard, cutSelectionToClipboard, requestPaste } = clip;
  const {
    requestDropTransfer, requestTransfer, handlePickerConfirm, confirmTransfer,
    cancelTransferPrompt,
  } = transfer;
  const {
    startFolderRename, changeFolderRename, cancelFolderRename, submitFolderRename,
  } = rename;
  const { changeWorkspace, unbindWorkspace } = effects;

  const projectPicker = (
    <Projects
      store={projects}
      root={rootPath}
      gen={rootGen}
      open={(item) =>
        void projects.switchTo(
          item ? "没能切换项目" : "没能添加项目",
          () => changeWorkspace(item),
        )}
      close={() => void projects.switchTo("没能关闭项目", unbindWorkspace)}
      recovery={
        screen.status === "ready" && screen.pendingKnown && screen.pending.length > 0 ? (
          <PendingRecoveryPanel
            pending={screen.pending}
            pendingKnown={screen.pendingKnown}
            retrying={screen.retrying}
            onRetry={(path) => void boot.retryPending(path)}
          />
        ) : null
      }
    />
  );
  const blockingDialog = (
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
  );

  if (screen.status !== "ready") {
    return (
      <>
        <BootScreen
          screen={screen}
          projects={projectPicker}
          onRetry={() => void boot.retry()}
          onRetryPending={(path) => void boot.retryPending(path)}
          windowControls={<WindowControls className="window-controls--boot" />}
        />
        {/* 关窗握手在启动页也会走，确认框不能等进库后才挂；2008 阻塞提示同样要在启动页可见。 */}
        <ClosePromptDialog store={autosave} />
        {blockingDialog}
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
      activeNote.body === undefined || !DocumentEditor ? <div aria-busy="true" /> : <EditorPane
        DocumentEditor={DocumentEditor}
        viewport={viewport}
        blossom={theme === "blossom"}
        editorWidth={editorWidth}
        onEditorWidthChange={selectEditorWidth}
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
        inert={projectState.switching}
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
            {projectPicker}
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
          if (previous.path !== next.path) {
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
      <UpdateNotice store={settings} />
      <SettingsDialog
        store={settings}
        fonts={fonts}
        appearance={appearance}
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
      {blockingDialog}
      <ToastHost store={toast} />
    </>
  );
}
