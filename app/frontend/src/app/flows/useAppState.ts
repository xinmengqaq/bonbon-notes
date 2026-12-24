import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import type { DeleteSelectionPlan, TransferPlan } from "../actions/index.ts";
import type { DeleteFocusPlan } from "../focus.ts";
import { createControl, createSession } from "../session.ts";
import type { Session } from "../session.ts";
import { clipboardCutAvailable, selectionKey } from "../../features/library/index.ts";
import { createSettingsStore } from "../../features/settings/index.ts";
import { createToastStore, failureFeedback } from "../../features/shell/index.ts";
import type { Failed } from "../../shared/call.ts";
import type { NoteTarget } from "../../shared/types.ts";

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
export type TransferPromptOrigin =
  | { readonly kind: "selection"; readonly signature: string }
  | { readonly kind: "clipboard"; readonly revision: number };

interface TransferPromptState {
  readonly plan: TransferPlan;
  /** 2004 重新预检再次确认时提示内容已变化。 */
  readonly changed: boolean;
  readonly origin: TransferPromptOrigin;
}

const NO_CUT_KEYS: ReadonlySet<string> = new Set();

export function useAppState() {
  /** 一次性结果的轻提示队列；宿主由 shell 统一挂载。 */
  const [toast] = useState(createToastStore);
  /** 只有必须停下处理的失败（2008）才留在确认框里。 */
  const [blockingNotice, setBlockingNotice] = useState<{ title: string; message: string } | null>(
    null,
  );
  /** 删除失败 2008 打开的阻塞提示框：由删除流程接管其关闭回焦，非删除流程沿用默认行为。 */
  const deleteBlockingOwnedRef = useRef(false);
  const reportFailure = useCallback(
    (title: string, failure: { code: number; message: string }): void => {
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
  const [control] = useState(() => createControl(reportFailure));
  const { boot, appearance, fonts, projects, editorWidth } = control;
  const projectState = useSyncExternalStore(projects.subscribe, projects.get, projects.get);
  const [session, setSession] = useState(createSession);
  const sessionRef = useRef(session);
  const [settings] = useState(() =>
    createSettingsStore({
      openExternal: control.api.openExternal,
      getPlatform: control.api.platformInfo,
      subscribeUpdateProgress: control.api.subscribeUpdateProgress,
      downloadUpdate: control.api.downloadUpdate,
      openInstaller: control.api.openUpdateInstaller,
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
  /** 新建成功后要把焦点交给编辑器的那篇；存目标身份键，null 表示没有待处理的焦点请求。 */
  const [focusEditorKey, setFocusEditorKey] = useState<string | null>(null);
  /** 命令面板开关；命令与笔记分别由下面的根层编排提供。 */
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 阅读模式占位符刷新期间临时借用编辑渲染露重试按钮；刷新完立即恢复，不改用户模式。 */
  const [mediaRetryPath, setMediaRetryPath] = useState<string | null>(null);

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

  return {
    boot, appearance, fonts, projects, editorWidth, session, sessionRef, settings, api, library, selection,
    search, tagFilter, form, folderDialog, editor, image, workspace, autosave, setDeleting,
    setDeletingNotes, setFolderDelete, setFolderRename, folderRenameRef, setTransferPrompt,
    pickerSignatureRef, setDirectoryBusy, directoryBusyRef, deleteFocusRef,
    deleteConfirmPendingRef, deleteFocusFrameRef, setBlockingNotice, toast, setFocusEditorKey,
    reportSessionFailure, deleting, deletingNotes, folderDelete, deleteBlockingOwnedRef,
    clipboard, folderPicker, transferPrompt, setRenameState, control, setSession,
    focusEditorKey, setMediaRetryPath, projectState, clipboardState, cutKeys, folderRename,
    directoryBusy, blockingNotice, paletteOpen, setPaletteOpen, mediaRetryPath,
  };
}
