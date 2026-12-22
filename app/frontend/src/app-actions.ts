/*
 * 根层笔记动作编排：笔记动作表、目录菜单动作分发与删除确认后的清理流程。
 * 动作表原语在 shell；业务规则留在这里和所属模块，不塞进 shell/lib。
 * 只由 app.tsx 调用；React 状态（失败反馈、删除确认）通过注入回调接入，Node 可直接测。
 */
import type { NoteCache } from "./api/cache.ts";
import type { AutosaveStore, TargetSaveResult } from "./features/autosave/store.ts";
import type { EditorStore } from "./features/editor/store.ts";
import type { FormStore } from "./features/form/store.ts";
import type { ImageStore } from "./features/image/store.ts";
import { LIBRARY_MENU_ITEMS, libraryMenuPaths } from "./features/library/menu.ts";
import type {
  LibraryMenuActionId,
  LibraryMenuTarget,
} from "./features/library/menu.ts";
import {
  libraryOperationsFor,
  mergeDeleteSelection,
} from "./features/library/operations.ts";
import {
  folderSelectionItem,
  noteSelectionItem,
} from "./features/library/selection.ts";
import type { SelectionItem } from "./features/library/selection.ts";
import {
  precheckProblemsOf,
  transferFailureTitle,
  transferTargetsOf,
} from "./features/library/transfer.ts";
import type { TransferOp } from "./features/library/transfer.ts";
import { folderPathLabel, parentDirOf } from "./features/library/tree.ts";
import type { PaletteCommand } from "./features/search/commands.ts";
import { createActionTable } from "./features/shell/actions.ts";
import type { ActionItem, ActionTable } from "./features/shell/actions.ts";
import type { WorkspaceStore } from "./features/workspace/store.ts";
import type { Failed, Outcome } from "./shared/call.ts";
import {
  copyItemsMessageOf,
  folderDeleteMessageOf,
  messageOf,
  moveItemsMessageOf,
  renameFolderInspectMessageOf,
  transferPrecheckBlocked,
} from "./shared/errors.ts";
import { noteKey, targetOfNote } from "./shared/target.ts";
import type {
  CopyItemsData,
  DeleteItemTarget,
  DeleteItemsData,
  DeletedItem,
  DuplicateItemsData,
  InspectFolderData,
  ItemTarget,
  MoveItemsData,
  MovedItem,
  Note,
  NoteRef,
  NoteTarget,
  PrecheckItemsData,
  RenameFolderData,
} from "./shared/types.ts";

/** 页面「更多」与右键菜单共用的笔记动作 id；后端 OpenNoteMenu 仍返回这三个字符串。 */
export const NOTE_ACTION_IDS = ["edit", "duplicate", "delete"] as const;

export interface NoteActionContext {
  target: NoteTarget;
}

/** 失败出口由 app.tsx 注入：2008 确认框，其余 Toast。 */
export type ReportFailure = (title: string, failure: Failed) => void;

export interface NoteActionDeps {
  api: {
    cache: Pick<NoteCache, "get">;
    duplicate(target: NoteTarget): Promise<Outcome<Note>>;
    /** 本地成功写入映射：动作执行前把捕获目标解析成最新本地版本/路径。 */
    resolveTarget?(target: NoteTarget): NoteTarget;
  };
  form: Pick<FormStore, "open">;
  reportFailure: ReportFailure;
  /** 删除动作只请求打开确认框并捕获目标；真正删除走确认后的清理流程。 */
  requestDelete(target: NoteTarget): void;
}

export interface NoteActions {
  table: ActionTable<NoteActionContext>;
  /** 目录菜单要显示的标签与顺序。 */
  items: ActionItem[];
}

export function createNoteActions(deps: NoteActionDeps): NoteActions {
  const resolve = (target: NoteTarget): NoteTarget =>
    deps.api.resolveTarget?.(target) ?? target;
  const table = createActionTable<NoteActionContext>([
    {
      id: "edit",
      label: LIBRARY_MENU_ITEMS.edit.label,
      category: "当前笔记",
      keywords: ["修改", "标题", "标签", "封面"],
      run: ({ target }) => {
        const resolved = resolve(target);
        const note = deps.api.cache.get(resolved.path);
        if (note !== undefined && note.id === resolved.id) {
          deps.form.open(note, resolved);
        }
      },
    },
    {
      id: "duplicate",
      label: LIBRARY_MENU_ITEMS.copy.label,
      category: "当前笔记",
      keywords: ["副本", "复制"],
      run: async ({ target }) => {
        const outcome = await deps.api.duplicate(resolve(target));
        if (!outcome.ok) {
          deps.reportFailure("没能复制这一页", outcome);
        }
      },
    },
    {
      id: "delete",
      label: LIBRARY_MENU_ITEMS.remove.label,
      category: "当前笔记",
      keywords: ["回收站", "删掉"],
      run: ({ target }) => {
        deps.requestDelete(resolve(target));
      },
    },
  ]);
  return { table, items: table.items(NOTE_ACTION_IDS) };
}

export interface LibraryMenuDeps {
  api: {
    revealItem(path: string): Promise<Outcome<unknown>>;
    openWorkspaceFolder(): Promise<Outcome<unknown>>;
  };
  actions: Pick<ActionTable<NoteActionContext>, "run">;
  reportFailure: ReportFailure;
  /** 把库根相对路径文本写入系统文本剪贴板；失败（拒绝/抛错）按反馈出口报告。 */
  writeClipboard(text: string): Promise<void> | void;
  /** 文件夹或多选删除：回传菜单打开时捕获的选择快照，由根层检查/确认后提交。 */
  requestDeleteSelection?(items: readonly SelectionItem[]): void;
  /** 复制：把菜单捕获的选择写入会话剪贴板，不直接创建文件。 */
  requestCopy?(items: readonly SelectionItem[]): void;
  /** 剪切：把菜单捕获的选择写入会话剪贴板并显示待移动状态，不立即改盘。 */
  requestCut?(items: readonly SelectionItem[]): void;
  /** 粘贴：把剪贴板对象按复制/剪切复制或移动到目标目录（"" 为根目录）。 */
  requestPaste?(dest: string): void;
  /** 文件夹/空白右键新建笔记：回传明确目标目录（"" 为根目录）。 */
  requestCreateNote?(dir: string): void;
  /** 文件夹/空白右键新建文件夹：回传明确父目录（"" 为根目录）。 */
  requestCreateFolder?(parent: string): void;
  /** 移动到…/复制到…：回传操作与菜单打开时的对象快照，由根层打开目录选择窗口。 */
  requestTransfer?(op: TransferOp, items: readonly SelectionItem[]): void;
  /** 文件夹「重命名」：回传文件夹路径，由根层进入行内编辑。 */
  requestFolderRename?(path: string): void;
}

/** 菜单对象转成移动/复制来源快照：仅笔记、单个文件夹或多选。 */
function transferMenuItems(context: LibraryMenuTarget): SelectionItem[] {
  if (context.kind === "note") {
    return [noteSelectionItem(context.target)];
  }
  if (context.kind === "folder") {
    return [folderSelectionItem(context.path)];
  }
  if (context.kind === "multi") {
    return [...context.items];
  }
  return [];
}

/**
 * 目录菜单动作分发：笔记上的编辑/删除交回笔记动作表；
 * 复制把菜单捕获的对象写入会话剪贴板，粘贴复制到右键文件夹/笔记所在目录/根目录；
 * 「复制相对路径」把库根相对路径按多行写入系统文本剪贴板；「在文件夹中显示」「打开工作区文件夹」
 * 调用只读入口，失败走现有 Toast 通道；单个文件夹与多选的「删除」把菜单打开时捕获的选择
 * 快照交给根层检查/确认后提交，不按菜单对象的数量生成标题或动作词。
 * 菜单打开后目标被外部删除或替换时，动作仍带打开菜单时捕获的目标，不会命中同 id 的另一份；
 * 笔记动作表会按本地成功写入映射解析目标，只读路径按捕获时路径交给后端复核。
 */
export async function runLibraryMenuAction(
  actionId: LibraryMenuActionId,
  context: LibraryMenuTarget,
  deps: LibraryMenuDeps,
): Promise<boolean> {
  if (actionId === "new-note" || actionId === "new-folder") {
    // 右键文件夹 → 该文件夹内；右键空白 → 根目录；其它对象不猜目标。
    if (context.kind !== "folder" && context.kind !== "blank") {
      return false;
    }
    if (context.kind === "blank" && context.filtered === true) {
      return false;
    }
    const dir = context.kind === "folder" ? context.path : "";
    if (actionId === "new-note") {
      if (deps.requestCreateNote === undefined) {
        return false;
      }
      deps.requestCreateNote(dir);
      return true;
    }
    if (deps.requestCreateFolder === undefined) {
      return false;
    }
    deps.requestCreateFolder(dir);
    return true;
  }
  if (actionId === "move-to" || actionId === "copy-to") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestTransfer === undefined) {
      return false;
    }
    deps.requestTransfer(actionId === "move-to" ? "move" : "copy", items);
    return true;
  }
  if (actionId === "rename") {
    if (context.kind !== "folder" || deps.requestFolderRename === undefined) {
      return false;
    }
    deps.requestFolderRename(context.path);
    return true;
  }
  if (actionId === "copy") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestCopy === undefined) {
      return false;
    }
    deps.requestCopy(items);
    return true;
  }
  if (actionId === "cut") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestCut === undefined) {
      return false;
    }
    deps.requestCut(items);
    return true;
  }
  if (actionId === "paste") {
    if (deps.requestPaste === undefined) {
      return false;
    }
    let dest: string;
    if (context.kind === "folder") {
      dest = context.path;
    } else if (context.kind === "note") {
      dest = parentDirOf(context.target.path);
    } else if (context.kind === "blank" && context.filtered !== true) {
      dest = "";
    } else {
      return false;
    }
    deps.requestPaste(dest);
    return true;
  }
  if (actionId === "edit" || actionId === "delete") {
    if (context.kind === "note") {
      return deps.actions.run(actionId, { target: context.target });
    }
    if (actionId === "delete" && context.kind === "folder") {
      if (deps.requestDeleteSelection === undefined) {
        return false;
      }
      deps.requestDeleteSelection([{ kind: "folder", path: context.path }]);
      return true;
    }
    return false;
  }
  if (actionId === "delete-many") {
    if (context.kind !== "multi") {
      return false;
    }
    const operations = libraryOperationsFor(context.items);
    if (!operations.actions.some((action) => action.id === "delete")) {
      return false;
    }
    if (deps.requestDeleteSelection === undefined) {
      return false;
    }
    deps.requestDeleteSelection(context.items);
    return true;
  }
  if (actionId === "copy-relative-path") {
    const paths = libraryMenuPaths(context).filter((path) => path !== "");
    if (paths.length === 0) {
      return false;
    }
    try {
      await deps.writeClipboard(paths.join("\n"));
    } catch {
      deps.reportFailure("没能复制相对路径", {
        ok: false,
        code: 0,
        message: messageOf(undefined),
      });
    }
    return true;
  }
  if (actionId === "reveal") {
    if (context.kind !== "note" && context.kind !== "folder") {
      return false;
    }
    const path = context.kind === "note" ? context.target.path : context.path;
    const outcome = await deps.api.revealItem(path);
    if (!outcome.ok) {
      deps.reportFailure("没能在文件夹中显示", outcome);
    }
    return true;
  }
  if (actionId === "open-workspace-folder") {
    if (context.kind !== "blank") {
      return false;
    }
    const outcome = await deps.api.openWorkspaceFolder();
    if (!outcome.ok) {
      deps.reportFailure("没能打开工作区文件夹", outcome);
    }
    return true;
  }
  return false;
}

type DeleteCache = Pick<NoteCache, "getTarget" | "add"> &  Partial<Pick<NoteCache, "confirmed" | "all">>;

interface DeleteSharedDeps {
  api: {
    resolveTarget?(target: NoteTarget): NoteTarget;
    /** 删除期间又产生新起草时需要把确认副本放回缓存，供另存/放弃处理。 */
    cache?: DeleteCache;
  };
  /** 删除前只等待并保存要删的那几篇；不能用全库 flush 或无法知道结果的 saveNow。 */
  autosave: Pick<AutosaveStore, "forget" | "flushTarget"> &
    Partial<Pick<AutosaveStore, "reportConflict">>;
  editor: Pick<EditorStore, "forget"> &
    Partial<Pick<EditorStore, "bodyOf" | "hasDraft">>;
  /** 删除成功后取消属于该目标的未完成图片任务；重复调用由 store 保证幂等。 */
  image?: Partial<Pick<ImageStore, "cancelTarget" | "forgetPath">>;
  workspace: Pick<WorkspaceStore, "get" | "close">;
  leaveEditor(): void;
  prepareBody(ref: NoteRef): void;
  reportFailure: ReportFailure;
}

export type RemoveNoteDeps = DeleteSharedDeps & {
  api: DeleteSharedDeps["api"] & {
    remove(target: NoteTarget): Promise<Outcome<unknown>>;
  };
};

export type RemoveNotesDeps = DeleteSharedDeps & {
  api: DeleteSharedDeps["api"] & {
    deleteItems(targets: readonly NoteTarget[]): Promise<Outcome<DeleteItemsData>>;
  };
};

interface FlushTargetDeps {
  api: {
    resolveTarget?(target: NoteTarget): NoteTarget;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
}

interface FlushedTarget {
  /** flush 前解析到的身份键；保存确认后路径变化时清理还要把旧键也忘掉。 */
  key: string;
  resolved: NoteTarget;
  target: NoteTarget;
}

type FlushTargetResult =
  | { ok: true; key: string; resolved: NoteTarget; target: NoteTarget }
  | { ok: false; resolved: NoteTarget; code: number; message: string };

type FlushAffectedResult =
  | { ok: true; items: FlushedTarget[] }
  | { ok: false; resolved: NoteTarget; code: number; message: string };

/** 只等待这一篇保存到最新目标；失败/冲突/图片未完成返回失败原因，不发后续请求。 */
async function flushTargetBeforeBatch(
  target: NoteTarget,
  deps: FlushTargetDeps,
): Promise<FlushTargetResult> {
  const resolved = deps.api.resolveTarget?.(target) ?? target;
  const key = noteKey(resolved);
  let flushed: TargetSaveResult;
  try {
    flushed = await deps.autosave.flushTarget(key);
  } catch {
    flushed = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!flushed.ok) {
    return {
      ok: false,
      resolved,
      code: flushed.code ?? 0,
      message: flushed.message ?? messageOf(undefined),
    };
  }
  return { ok: true, key, resolved, target: flushed.target ?? resolved };
}

/** 批量操作共用：按 (id, path) 去重后逐篇等待保存，任一失败整体停下并带回出错的那一篇。 */
async function flushAffectedTargets(
  targets: readonly NoteTarget[],
  deps: FlushTargetDeps,
): Promise<FlushAffectedResult> {
  const seen = new Set<string>();
  const items: FlushedTarget[] = [];
  for (const target of targets) {
    const key = noteKey(target);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const result = await flushTargetBeforeBatch(target, deps);
    if (!result.ok) {
      return result;
    }
    items.push({ key: result.key, resolved: result.resolved, target: result.target });
  }
  return { ok: true, items };
}

interface DeleteCapture {
  /** flush 前的目标身份键；保存确认后路径变化时清理还要把旧键也忘掉。 */
  key: string;
  target: NoteTarget;
  preserved: Note | undefined;
  bodyBefore: string | undefined;
  hadDraft: boolean;
}

function captureDelete(pre: { key: string; target: NoteTarget }, deps: DeleteSharedDeps): DeleteCapture {
  const ref: NoteRef = { id: pre.target.id, path: pre.target.path };
  return {
    key: pre.key,
    target: pre.target,
    preserved: deps.api.cache?.confirmed?.(ref) ?? deps.api.cache?.getTarget(ref),
    bodyBefore: deps.editor.bodyOf?.(ref),
    hadDraft: deps.editor.hasDraft?.(ref) ?? false,
  };
}

/**
 * 回收成功后的清理（单篇与批量共用）：取消图片任务；请求在途期间又产生新草稿时
 * 保留确认副本与草稿并转入缺失冲突，不提前忘掉页签/自动保存；否则清掉被删目标路径的状态并切到相邻页。
 */
function finishDeleted(pre: DeleteCapture, deps: DeleteSharedDeps): void {
  const ref: NoteRef = { id: pre.target.id, path: pre.target.path };
  // 目标已回收：该笔记的读图中/保存中/已完成图片任务都作废，迟到回包不能再写或结算。
  deps.image?.cancelTarget?.(ref);
  const hasDraftAfter = deps.editor.hasDraft?.(ref) ?? false;
  const bodyAfter = deps.editor.bodyOf?.(ref);
  // 删除请求在途时用户又输入：回收虽已成功，但期间新草稿不能跟着旧目标被清掉。
  const editedDuringDelete = pre.hadDraft
    ? hasDraftAfter && bodyAfter !== pre.bodyBefore
    : hasDraftAfter;
  if (editedDuringDelete) {
    if (pre.preserved !== undefined) {
      deps.api.cache?.add(pre.preserved);
    }
    const conflictTarget: NoteTarget =
      pre.preserved === undefined
        ? pre.target
        : { id: pre.preserved.id, path: pre.preserved.path, baseMtime: pre.preserved.mtime };
    // 保留新草稿并登记为文件消失冲突，让用户另存或明确放弃；不提前清页签/草稿。
    deps.autosave.reportConflict?.(conflictTarget, 1001, null);
    return;
  }
  const finalKey = noteKey(ref);
  // 删完先让自动保存与编辑器忘掉这一目标，定时器才不会再拿草稿去发 SaveBody。
  deps.autosave.forget(finalKey);
  if (finalKey !== pre.key) {
    deps.autosave.forget(pre.key);
  }
  deps.image?.forgetPath?.(ref.path);
  deps.editor.forget(ref);
  deps.leaveEditor();
  deps.workspace.close(finalKey);
  const next = deps.workspace.get().active;
  if (next !== null) {
    deps.prepareBody(next);
  }
}

/**
 * 删除确认后的清理：先只保存这一篇并确认最新目标，再发删除请求；
 * 保存失败、图片未完成或目标在等待中变化都在删除前停下并保留草稿。
 * 回收失败只反馈、不碰关联状态；回收成功后的清理见 finishDeleted。
 */
export async function removeNote(target: NoteTarget, deps: RemoveNoteDeps): Promise<void> {
  const flushed = await flushTargetBeforeBatch(target, deps);
  if (!flushed.ok) {
    deps.reportFailure("没能删掉这一页", {
      ok: false,
      code: flushed.code,
      message: flushed.message,
    });
    return;
  }
  const pre = captureDelete(
    { key: flushed.key, target: flushed.target },
    deps,
  );
  const outcome = await deps.api.remove(flushed.target);
  if (!outcome.ok) {
    deps.reportFailure("没能删掉这一页", outcome);
    return;
  }
  finishDeleted(pre, deps);
}

function noteTitleOf(
  cache: Pick<NoteCache, "getTarget"> | undefined,
  target: NoteTarget,
): string {
  const title = cache?.getTarget({ id: target.id, path: target.path })?.title.trim() ?? "";
  return title === "" ? "没有标题" : title;
}

function pathWithinFolder(path: string, folder: string): boolean {
  return folder !== "" && path.startsWith(`${folder}/`);
}

export interface DeleteFolderTarget {
  readonly path: string;
  readonly fingerprint: string;
}

export interface DeletionRequest {
  /** 界面归并后的最上层文件夹与确认时指纹；后端独立再归并一次。 */
  readonly folders: readonly DeleteFolderTarget[];
  /** 夹外单独删除的笔记目标；夹内笔记随文件夹一起提交与清理。 */
  readonly notes: readonly NoteTarget[];
}

export type DeletionFailure =
  | {
      readonly stage: "flush";
      readonly resolved: NoteTarget;
      readonly code: number;
      readonly message: string;
    }
  | { readonly stage: "submit"; readonly outcome: Failed };

export type DeletionResult =
  | { readonly ok: true; readonly deleted: readonly DeletedItem[] }
  | { readonly ok: false; readonly failure: DeletionFailure };

export type RemoveTargetsDeps = Omit<RemoveNotesDeps, "api"> & {
  api: DeleteSharedDeps["api"] & {
    deleteItems(targets: readonly DeleteItemTarget[]): Promise<Outcome<DeleteItemsData>>;
    cache?: DeleteCache;
  };
};

/**
 * 批量删除编排（笔记与文件夹共用）：受影响的笔记 = 夹外选中笔记 + 缓存中位于待删文件夹内的笔记，
 * 逐篇等待保存；任一失败整体停下并指出是哪一篇，不发删除请求。全部通过后用保存确认后的最新
 * 笔记目标与确认时文件夹指纹发一次 deleteItems（文件夹在前、笔记在后；夹内笔记不单独提交）。
 * 成功后只按返回的已删列表清理：文件夹清理其内已捕获的笔记，笔记按身份清理；
 * 失败（2004/2007/2008/其他）不清理、不动草稿与页签。
 */
export async function removeTargets(
  request: DeletionRequest,
  deps: RemoveTargetsDeps,
): Promise<DeletionResult> {
  const folders = request.folders.filter((folder) => folder.path !== "");
  const folderPaths = folders.map((folder) => folder.path);
  const affected: NoteTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (target: NoteTarget): void => {
    const key = noteKey(target);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    affected.push(target);
  };
  for (const target of request.notes) {
    addTarget(target);
  }
  if (folderPaths.length > 0) {
    for (const note of deps.api.cache?.all?.() ?? []) {
      if (folderPaths.some((folder) => pathWithinFolder(note.path, folder))) {
        addTarget(targetOfNote(note));
      }
    }
  }
  if (affected.length === 0 && folders.length === 0) {
    return { ok: true, deleted: [] };
  }
  const flushed = await flushAffectedTargets(affected, deps);
  if (!flushed.ok) {
    return {
      ok: false,
      failure: {
        stage: "flush",
        resolved: flushed.resolved,
        code: flushed.code,
        message: flushed.message,
      },
    };
  }
  const requests = flushed.items.map((item) => ({
    key: item.key,
    target: deps.api.resolveTarget?.(item.target) ?? item.target,
  }));
  const captures = new Map<string, DeleteCapture>();
  for (const requestItem of requests) {
    captures.set(noteKey(requestItem.target), captureDelete(requestItem, deps));
  }
  const items: DeleteItemTarget[] = [];
  for (const folder of folders) {
    items.push({ kind: "folder", path: folder.path, fingerprint: folder.fingerprint });
  }
  for (const requestItem of requests) {
    if (folderPaths.some((folder) => pathWithinFolder(requestItem.target.path, folder))) {
      continue;
    }
    items.push({
      id: requestItem.target.id,
      path: requestItem.target.path,
      baseMtime: requestItem.target.baseMtime,
    });
  }
  if (items.length === 0) {
    return { ok: true, deleted: [] };
  }
  let outcome: Outcome<DeleteItemsData>;
  try {
    outcome = await deps.api.deleteItems(items);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!outcome.ok) {
    return { ok: false, failure: { stage: "submit", outcome } };
  }
  const cleaned = new Set<string>();
  for (const deleted of outcome.data.deleted) {
    if (deleted.kind === "folder") {
      for (const requestItem of requests) {
        if (!pathWithinFolder(requestItem.target.path, deleted.path)) {
          continue;
        }
        const key = noteKey(requestItem.target);
        if (cleaned.has(key)) {
          continue;
        }
        cleaned.add(key);
        const capture = captures.get(key);
        if (capture !== undefined) {
          finishDeleted(capture, deps);
        }
      }
      continue;
    }
    const key = noteKey({ id: deleted.id, path: deleted.path });
    if (cleaned.has(key)) {
      continue;
    }
    cleaned.add(key);
    const capture = captures.get(key);
    if (capture !== undefined) {
      finishDeleted(capture, deps);
    }
  }
  return { ok: true, deleted: outcome.data.deleted };
}

export async function removeNotes(
  targets: readonly NoteTarget[],
  deps: RemoveNotesDeps,
): Promise<boolean> {
  if (targets.length === 0) {
    return false;
  }
  const result = await removeTargets(
    { folders: [], notes: targets },
    {
      ...deps,
      api: {
        ...deps.api,
        deleteItems: async (items) =>
          deps.api.deleteItems(items as readonly NoteTarget[]),
      },
    },
  );
  if (result.ok) {
    return true;
  }
  if (result.failure.stage === "flush") {
    const failure = result.failure;
    deps.reportFailure(`没能删除《${noteTitleOf(deps.api.cache, failure.resolved)}》`, {
      ok: false,
      code: failure.code,
      message: failure.message,
    });
    return false;
  }
  deps.reportFailure("没能删除选中的笔记", result.failure.outcome);
  return false;
}

export interface DeleteFolderInfo {
  readonly path: string;
  readonly notes: number;
  readonly otherFiles: number;
  readonly subfolders: number;
  readonly fingerprint: string;
}

export interface DeleteSelectionPlan {
  /** 发起删除时的选择快照；重新取数后再次确认仍按这份快照核对。 */
  readonly selection: readonly SelectionItem[];
  /** 归并后的最上层文件夹与实际检查结果（含确认指纹）。 */
  readonly folders: readonly DeleteFolderInfo[];
  /** 夹外单独选中的笔记目标快照。 */
  readonly notes: readonly NoteTarget[];
}

export interface InspectDeleteDeps {
  api: {
    inspectFolder(path: string): Promise<Outcome<InspectFolderData>>;
    cache: Pick<NoteCache, "getTarget">;
  };
}

export type InspectDeleteResult =
  | { readonly ok: true; readonly plan: DeleteSelectionPlan }
  | { readonly ok: false; readonly title: string; readonly failure: Failed };

export function deleteFailureTitle(
  folders: readonly { readonly path: string }[],
  notesCount: number,
): string {
  if (folders.length === 1 && notesCount === 0) {
    return `没能删除「${folderPathLabel(folders[0]!.path)}」`;
  }
  return "没能删除选中的对象";
}

/**
 * 删除前检查：按 §6.3 归并父子选择，读取夹外笔记目标并对每个最上层文件夹调用 InspectFolder。
 * 选择中有夹外笔记已不在缓存时按目标失效停下（1001），文件夹检查失败原样交回；不写盘。
 */
export async function inspectDeleteSelection(
  items: readonly SelectionItem[],
  deps: InspectDeleteDeps,
): Promise<InspectDeleteResult> {
  const merged = mergeDeleteSelection(items);
  const title = deleteFailureTitle(
    merged.folders.map((path) => ({ path })),
    merged.notes.length,
  );
  const notes: NoteTarget[] = [];
  for (const item of merged.notes) {
    const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
    if (note === undefined) {
      return {
        ok: false,
        title,
        failure: { ok: false, code: 1001, message: folderDeleteMessageOf(1001) },
      };
    }
    notes.push(targetOfNote(note));
  }
  const folders: DeleteFolderInfo[] = [];
  for (const path of merged.folders) {
    const outcome = await deps.api.inspectFolder(path);
    if (!outcome.ok) {
      return { ok: false, title, failure: outcome };
    }
    folders.push({
      path,
      notes: outcome.data.notes,
      otherFiles: outcome.data.otherFiles,
      subfolders: outcome.data.subfolders,
      fingerprint: outcome.data.fingerprint,
    });
  }
  return { ok: true, plan: { selection: [...items], folders, notes } };
}

export interface ConfirmDeleteDeps extends RemoveTargetsDeps {
  inspect: InspectDeleteDeps["api"];
  /** 重新取数前后核对会话、代际与选择未变；不成立时停下，不弹旧范围。 */
  isStillCurrent?: () => boolean;
}

export type ConfirmDeleteOutcome =
  | { readonly kind: "deleted"; readonly deleted: readonly DeletedItem[] }
  | { readonly kind: "failed"; readonly title: string; readonly failure: Failed }
  | { readonly kind: "changed"; readonly plan: DeleteSelectionPlan }
  | { readonly kind: "stale" };

/**
 * 确认后的删除提交：先按计划提交一次 deleteItems。2004 且含文件夹时表示目录内容或指纹变了，
 * 不把笔记的 2004 文案直接抛给用户：重新 InspectFolder（放进选择/会话是否仍一致由 isStillCurrent 决定），
 * 成功后返回新计划供界面带着新指纹再次确认；失败（2007/2008/1006 等）原样交回由根层停下处理。
 */
export async function confirmDeleteSelection(
  plan: DeleteSelectionPlan,
  deps: ConfirmDeleteDeps,
): Promise<ConfirmDeleteOutcome> {
  const stillCurrent = (): boolean => deps.isStillCurrent?.() ?? true;
  if (!stillCurrent()) {
    return { kind: "stale" };
  }
  const result = await removeTargets(
    {
      folders: plan.folders.map((folder) => ({
        path: folder.path,
        fingerprint: folder.fingerprint,
      })),
      notes: plan.notes,
    },
    deps,
  );
  if (result.ok) {
    return { kind: "deleted", deleted: result.deleted };
  }
  if (result.failure.stage === "flush") {
    const failure = result.failure;
    return {
      kind: "failed",
      title: `没能删除《${noteTitleOf(deps.api.cache, failure.resolved)}》`,
      failure: { ok: false, code: failure.code, message: failure.message },
    };
  }
  const outcome = result.failure.outcome;
  if (outcome.code === 2004 && plan.folders.length > 0) {
    if (!stillCurrent()) {
      return { kind: "stale" };
    }
    const replanned = await inspectDeleteSelection(plan.selection, { api: deps.inspect });
    if (!stillCurrent()) {
      return { kind: "stale" };
    }
    if (!replanned.ok) {
      return { kind: "failed", title: replanned.title, failure: replanned.failure };
    }
    return { kind: "changed", plan: replanned.plan };
  }
  let failure: Failed = outcome;
  if (outcome.code === 1001 && plan.folders.length > 0) {
    failure = { ok: false, code: 1001, message: folderDeleteMessageOf(1001) };
  }
  return { kind: "failed", title: deleteFailureTitle(plan.folders, plan.notes.length), failure };
}

/** 请求目标取最新本地确认副本的版本证据；找不到同路径确认副本时沿用 flush 解析结果。 */
function requestTargetFor(
  target: NoteTarget,
  api: {
    resolveTarget?(target: NoteTarget): NoteTarget;
    cache?: Pick<NoteCache, "getTarget"> & Partial<Pick<NoteCache, "confirmed">>;
  },
): NoteTarget {
  const resolved = api.resolveTarget?.(target) ?? target;
  const confirmed = api.cache?.confirmed?.({ id: resolved.id, path: resolved.path });
  if (
    confirmed !== undefined &&
    confirmed.id === resolved.id &&
    confirmed.path === resolved.path &&
    confirmed.mtime >= resolved.baseMtime
  ) {
    return { id: resolved.id, path: resolved.path, baseMtime: confirmed.mtime };
  }
  return resolved;
}

export interface DuplicateNotesDeps {
  api: {
    duplicateItems(targets: readonly NoteTarget[]): Promise<Outcome<DuplicateItemsData>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
    cache?: Pick<NoteCache, "getTarget"> & Partial<Pick<NoteCache, "confirmed">>;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
  reportFailure: ReportFailure;
}

/**
 * 批量复制编排：与批量删除共用等待段，逐篇等待源笔记保存；任一失败整体停下并指出是哪一篇。
 * 全部通过后一次 duplicateItems，成功后副本由 api 按返回的新笔记加入副本；源文件与选择不变。
 */
export async function duplicateNotes(
  targets: readonly NoteTarget[],
  deps: DuplicateNotesDeps,
): Promise<boolean> {
  if (targets.length === 0) {
    return false;
  }
  const flushed = await flushAffectedTargets(targets, deps);
  if (!flushed.ok) {
    deps.reportFailure(`没能复制《${noteTitleOf(deps.api.cache, flushed.resolved)}》`, {
      ok: false,
      code: flushed.code,
      message: flushed.message,
    });
    return false;
  }
  const requestTargets = flushed.items.map((item) => requestTargetFor(item.target, deps.api));
  let outcome: Outcome<DuplicateItemsData>;
  try {
    outcome = await deps.api.duplicateItems(requestTargets);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!outcome.ok) {
    deps.reportFailure("没能复制选中的笔记", outcome);
    return false;
  }
  return true;
}

export interface TransferPlan {
  readonly op: TransferOp;
  readonly dest: string;
  /** 发起时捕获的选择签名；预检、确认与提交前核对未变。 */
  readonly signature: string;
  readonly selection: readonly SelectionItem[];
  readonly precheck: PrecheckItemsData;
}

function transferMissingMessage(op: TransferOp): string {
  return op === "move" ? moveItemsMessageOf(1001) : copyItemsMessageOf(1001);
}

function transferTitleOf(op: TransferOp): string {
  return op === "move" ? "没能移动选中的对象" : "没能复制选中的对象";
}

export interface TransferPrecheckDeps {
  api: {
    precheckItems(
      op: "move" | "copy",
      dest: string,
      targets: readonly ItemTarget[],
    ): Promise<Outcome<PrecheckItemsData>>;
    cache: Pick<NoteCache, "getTarget">;
  };
  /** 会话、代际与选择签名是否仍是发起时的状态。 */
  isStillCurrent(): boolean;
}

export type TransferPrecheckOutcome =
  | { readonly kind: "ready"; readonly plan: TransferPlan }
  | { readonly kind: "noop"; readonly dest: string }
  | { readonly kind: "failed"; readonly title: string; readonly failure: Failed }
  | { readonly kind: "stale" };

/**
 * 移动/复制的只读预检：按归并后的选择向安全执行层取冲突、无需移动、引用与文件夹指纹；
 * 同名冲突、无法重定位引用、外部引用方一律阻止并带出路径，不覆盖也不跳过。
 */
export async function precheckTransfer(
  op: TransferOp,
  dest: string,
  selection: readonly SelectionItem[],
  signature: string,
  deps: TransferPrecheckDeps,
): Promise<TransferPrecheckOutcome> {
  const title = transferTitleOf(op);
  const resolved = transferTargetsOf(selection, (item) => {
    const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
    return note === undefined ? null : targetOfNote(note);
  });
  if (resolved.missing !== null || resolved.targets.length === 0) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: 1001, message: transferMissingMessage(op) },
    };
  }
  let outcome: Outcome<PrecheckItemsData>;
  try {
    outcome = await deps.api.precheckItems(op, dest, resolved.targets);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!outcome.ok) {
    return { kind: "failed", title, failure: outcome };
  }
  const precheck = outcome.data;
  const blocked = transferPrecheckBlocked(op, precheckProblemsOf(precheck));
  if (blocked !== null) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: blocked.code, message: blocked.message },
    };
  }
  if (precheck.items.length === 0) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: 0, message: messageOf(undefined) },
    };
  }
  if (op === "move" && precheck.items.every((item) => item.noop === true)) {
    return { kind: "noop", dest };
  }
  return {
    kind: "ready",
    plan: { op, dest, signature, selection: [...selection], precheck },
  };
}

export interface TransferSubmitDeps {
  api: {
    precheckItems(
      op: "move" | "copy",
      dest: string,
      targets: readonly ItemTarget[],
    ): Promise<Outcome<PrecheckItemsData>>;
    moveItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<MoveItemsData>>;
    copyItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<CopyItemsData>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
    cache: Pick<NoteCache, "getTarget" | "all">;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
  isStillCurrent(): boolean;
  /** 2004 且含文件夹时是否重新预检并交回界面再次确认；拖拽直接执行时传 false，按失败交回。 */
  replanChanged?: boolean;
}

export type TransferSubmitOutcome =
  | { readonly kind: "moved"; readonly plan: TransferPlan; readonly data: MoveItemsData }
  | { readonly kind: "copied"; readonly plan: TransferPlan; readonly data: CopyItemsData }
  | { readonly kind: "changed"; readonly plan: TransferPlan }
  | {
      readonly kind: "flush-failed";
      readonly resolved: NoteTarget;
      readonly code: number;
      readonly message: string;
    }
  | { readonly kind: "failed"; readonly title: string; readonly failure: Failed }
  | { readonly kind: "stale" };

/**
 * 确认后的移动/复制提交：先等待所有受影响到已打开笔记保存（选中笔记、移动/复制文件夹内笔记），
 * 任一失败停下并带回篇名不发请求；全部通过后一次提交，文件夹项携带预检指纹、笔记项带最新版本。
 * 2004 且涉及文件夹时重新预检并交回界面带着新指纹再次确认；其余失败原样交回，不动关联状态。
 */
export async function submitTransfer(
  plan: TransferPlan,
  deps: TransferSubmitDeps,
): Promise<TransferSubmitOutcome> {
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  const items = plan.precheck.items;
  const failureTitle = transferFailureTitle(plan.op, items);
  const folders = items.filter((item) => item.kind === "folder");
  const noteItems = items.filter((item) => item.kind === "note");

  const affected: NoteTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (target: NoteTarget): void => {
    const key = noteKey(target);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    affected.push(target);
  };
  for (const item of noteItems) {
    if (item.id === undefined || item.id === "") {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
    if (note === undefined) {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    addTarget(targetOfNote(note));
  }
  if (folders.length > 0) {
    for (const note of deps.api.cache.all()) {
      if (folders.some((folder) => pathWithinFolder(note.path, folder.path))) {
        addTarget(targetOfNote(note));
      }
    }
  }

  let flushed: { ok: true; items: FlushedTarget[] } | {
    ok: false;
    resolved: NoteTarget;
    code: number;
    message: string;
  };
  if (affected.length === 0) {
    flushed = { ok: true, items: [] };
  } else {
    flushed = await flushAffectedTargets(affected, deps);
  }
  if (!flushed.ok) {
    return {
      kind: "flush-failed",
      resolved: flushed.resolved,
      code: flushed.code,
      message: flushed.message,
    };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }

  const latest = new Map<string, NoteTarget>();
  for (const entry of flushed.items) {
    latest.set(entry.key, entry.target);
    latest.set(noteKey(entry.resolved), entry.target);
    latest.set(noteKey(entry.target), entry.target);
  }

  const targets: ItemTarget[] = [];
  for (const item of items) {
    if (item.kind === "folder") {
      if (item.fingerprint === undefined || item.fingerprint === "") {
        return {
          kind: "failed",
          title: failureTitle,
          failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
        };
      }
      targets.push({ kind: "folder", path: item.path, fingerprint: item.fingerprint });
      continue;
    }
    if (item.id === undefined || item.id === "") {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    let target = latest.get(noteKey({ id: item.id, path: item.path }));
    if (target === undefined) {
      const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
      if (note === undefined) {
        return {
          kind: "failed",
          title: failureTitle,
          failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
        };
      }
      target = targetOfNote(note);
    }
    targets.push({ id: target.id, path: target.path, baseMtime: target.baseMtime });
  }

  let outcome: Outcome<MoveItemsData | CopyItemsData>;
  try {
    outcome =
      plan.op === "move"
        ? await deps.api.moveItems(plan.dest, targets)
        : await deps.api.copyItems(plan.dest, targets);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!outcome.ok) {
    if (outcome.code === 2004 && folders.length > 0 && deps.replanChanged !== false) {
      const replanned = await precheckTransfer(
        plan.op,
        plan.dest,
        plan.selection,
        plan.signature,
        {
          api: { precheckItems: deps.api.precheckItems, cache: deps.api.cache },
          isStillCurrent: deps.isStillCurrent,
        },
      );
      if (replanned.kind === "ready") {
        return { kind: "changed", plan: replanned.plan };
      }
      if (replanned.kind === "stale") {
        return { kind: "stale" };
      }
      if (replanned.kind === "failed") {
        return { kind: "failed", title: replanned.title, failure: replanned.failure };
      }
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    return { kind: "failed", title: failureTitle, failure: outcome };
  }
  if (plan.op === "move") {
    return { kind: "moved", plan, data: outcome.data as MoveItemsData };
  }
  return { kind: "copied", plan, data: outcome.data as CopyItemsData };
}

export interface TransferMigrateDeps {
  migrateNote(previous: NoteRef, next: NoteTarget): void;
  forgetFolders(paths: readonly string[]): void;
}

export interface TransferApplySummary {
  readonly selection: readonly SelectionItem[];
  readonly focus: SelectionItem | null;
  readonly revealPath: string;
  readonly hasFolderChange: boolean;
}

/**
 * 移动成功后的状态迁移：按返回的每篇旧/新路径迁移页签、草稿、自动保存与图片目标；
 * 新位置选择顶层已移动对象并定位到第一项，文件夹旧路径立即从树中移除。
 */
export function applyMoveSuccess(
  data: MoveItemsData,
  plan: TransferPlan,
  deps: TransferMigrateDeps,
): TransferApplySummary {
  for (const item of data.moved) {
    if (
      item.kind !== "note" ||
      item.note === undefined ||
      item.id === undefined ||
      item.id === ""
    ) {
      continue;
    }
    deps.migrateNote({ id: item.id, path: item.from }, targetOfNote(item.note));
  }
  const folderMoves = data.moved.filter(
    (item) => item.kind === "folder" && item.noop !== true && item.from !== item.to,
  );
  if (folderMoves.length > 0) {
    deps.forgetFolders(folderMoves.map((item) => item.from));
  }
  const movedNotes = new Map<string, MovedItem>();
  for (const item of data.moved) {
    if (item.kind === "note" && item.id !== undefined && item.id !== "") {
      movedNotes.set(noteKey({ id: item.id, path: item.from }), item);
    }
  }
  const folderTargets = new Map<string, string>();
  for (const item of folderMoves) {
    folderTargets.set(item.from, item.to);
  }
  const selection: SelectionItem[] = [];
  for (const item of plan.precheck.items) {
    if (item.noop === true) {
      continue;
    }
    if (item.kind === "folder") {
      selection.push(folderSelectionItem(folderTargets.get(item.path) ?? item.target));
      continue;
    }
    if (item.id === undefined || item.id === "") {
      continue;
    }
    const moved = movedNotes.get(noteKey({ id: item.id, path: item.path }));
    if (moved?.note !== undefined) {
      selection.push(noteSelectionItem({ id: moved.note.id, path: moved.note.path }));
    } else {
      selection.push(noteSelectionItem({ id: item.id, path: item.target }));
    }
  }
  const focus = selection[0] ?? null;
  return {
    selection,
    focus,
    revealPath: focus?.path ?? plan.dest,
    hasFolderChange: folderMoves.length > 0,
  };
}

/** 复制成功后的定位：不改源文件与源状态，按后端返回的新文件夹/新笔记选中顶层副本并定位。 */
export function applyCopySuccess(
  data: CopyItemsData,
  plan: TransferPlan,
): TransferApplySummary {
  const copiedFolders = data.folders ?? [];
  const selection: SelectionItem[] = [];
  for (const item of plan.precheck.items) {
    if (item.kind === "folder") {
      const copied =
        copiedFolders.find((folder) => folder.from === item.path && folder.to === item.target) ??
        copiedFolders.find((folder) => folder.from === item.path);
      selection.push(folderSelectionItem(copied?.to ?? item.target));
      continue;
    }
    const copiedNote = data.notes.find((note) => note.path === item.target);
    if (copiedNote !== undefined) {
      selection.push(noteSelectionItem({ id: copiedNote.id, path: copiedNote.path }));
    }
  }
  const focus = selection[0] ?? null;
  return {
    selection,
    focus,
    revealPath: focus?.path ?? plan.dest,
    hasFolderChange:
      copiedFolders.length > 0 || plan.precheck.items.some((item) => item.kind === "folder"),
  };
}

export interface RenameFolderDeps {
  api: {
    inspectFolder(path: string): Promise<Outcome<InspectFolderData>>;
    renameFolder(
      path: string,
      name: string,
      fingerprint: string,
    ): Promise<Outcome<RenameFolderData>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
    cache: Pick<NoteCache, "getTarget" | "all">;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
  migrateNote(previous: NoteRef, next: NoteTarget): void;
  isStillCurrent(): boolean;
}

export type RenameFolderOutcome =
  | {
      readonly kind: "renamed";
      readonly oldPath: string;
      readonly newPath: string;
      readonly moved: readonly MovedItem[];
    }
  | { readonly kind: "noop"; readonly path: string }
  | {
      readonly kind: "flush-failed";
      readonly resolved: NoteTarget;
      readonly code: number;
      readonly message: string;
    }
  | { readonly kind: "failed"; readonly code: number; readonly message: string }
  | { readonly kind: "stale" };

/**
 * 文件夹行内重命名：先逐篇等待夹内已打开笔记保存（保存会改变目录指纹），
 * 再用 InspectFolder 取只读指纹并调 RenameFolder；成功后逐篇迁移夹内笔记的页签/草稿/自动保存。
 * 名称规则与重名/危险对象/外部引用都交后端判定，失败不移动任何关联状态。
 */
export async function renameFolderInline(
  path: string,
  name: string,
  deps: RenameFolderDeps,
): Promise<RenameFolderOutcome> {
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  const affected: NoteTarget[] = [];
  const seen = new Set<string>();
  for (const note of deps.api.cache.all()) {
    if (!pathWithinFolder(note.path, path)) {
      continue;
    }
    const target = targetOfNote(note);
    const key = noteKey(target);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    affected.push(target);
  }
  if (affected.length > 0) {
    const flushed = await flushAffectedTargets(affected, deps);
    if (!flushed.ok) {
      return {
        kind: "flush-failed",
        resolved: flushed.resolved,
        code: flushed.code,
        message: flushed.message,
      };
    }
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  let inspected: Outcome<InspectFolderData>;
  try {
    inspected = await deps.api.inspectFolder(path);
  } catch {
    inspected = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!inspected.ok) {
    return {
      kind: "failed",
      code: inspected.code,
      message: renameFolderInspectMessageOf(inspected.code, inspected.message),
    };
  }
  let outcome: Outcome<RenameFolderData>;
  try {
    outcome = await deps.api.renameFolder(path, name, inspected.data.fingerprint);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!outcome.ok) {
    return { kind: "failed", code: outcome.code, message: outcome.message };
  }
  const folder = outcome.data.moved[0];
  if (folder === undefined || folder.kind !== "folder") {
    return { kind: "failed", code: 0, message: messageOf(undefined) };
  }
  if (folder.noop === true || folder.from === folder.to) {
    return { kind: "noop", path: folder.to };
  }
  for (const item of outcome.data.moved) {
    if (
      item.kind === "note" &&
      item.note !== undefined &&
      item.id !== undefined &&
      item.id !== ""
    ) {
      deps.migrateNote({ id: item.id, path: item.from }, targetOfNote(item.note));
    }
  }
  return {
    kind: "renamed",
    oldPath: folder.from,
    newPath: folder.to,
    moved: outcome.data.moved,
  };
}

export const GLOBAL_COMMAND_IDS = [  "new-note",
  "new-folder",
  "save",
  "refresh-order",
  "locate-active",
  "open-settings",
] as const;

export interface GlobalCommandContext {
  activeKey: string | null;
  activeTarget: NoteTarget | null;
}

export interface GlobalCommandDeps {
  /** 与目录「新建笔记」同一入口：目录还没就绪时由 app 拦住。 */
  openCreate(): void;
  /** 与目录「新建文件夹」同一入口：目录还没就绪时由 app 拦住。 */
  openCreateFolder(): void;
  /** 手动保存当前篇；走 autosave 的立即保存能力。 */
  saveNow(key: string): void;
  refreshOrder(): void;
  /** 回到目录树并展开到当前笔记所在路径；由 app 组合搜索、标签与侧栏面板状态。 */
  locateActive(target: NoteTarget): void;
  openSettings(): void;
}

export interface GlobalCommands {
  table: ActionTable<GlobalCommandContext>;
  items: ActionItem[];
}

/** 命令面板里的全局动作：用同一张 shell 动作表登记，执行入口由 app 注入。 */
export function createGlobalCommands(deps: GlobalCommandDeps): GlobalCommands {
  const table = createActionTable<GlobalCommandContext>([
    {
      id: "new-note",
      label: "新建笔记",
      category: "笔记",
      keywords: ["写一页", "创建", "create"],
      run: () => {
        deps.openCreate();
      },
    },
    {
      id: "new-folder",
      label: "新建文件夹",
      category: "目录",
      keywords: ["文件夹", "目录", "创建", "folder"],
      run: () => {
        deps.openCreateFolder();
      },
    },
    {
      id: "save",
      label: "保存当前笔记",
      category: "笔记",
      keywords: ["保存", "save"],
      run: ({ activeKey }) => {
        if (activeKey !== null) {
          deps.saveNow(activeKey);
        }
      },
    },
    {
      id: "refresh-order",
      label: "刷新目录排序",
      category: "目录",
      keywords: ["刷新", "排序", "最近更新"],
      run: () => {
        deps.refreshOrder();
      },
    },
    {
      id: "locate-active",
      label: "定位当前笔记",
      category: "目录",
      keywords: ["定位", "当前", "目录", "文件树", "找到"],
      run: ({ activeTarget }) => {
        if (activeTarget !== null) {
          deps.locateActive(activeTarget);
        }
      },
    },
    {
      id: "open-settings",
      label: "打开设置",
      category: "应用",
      keywords: ["设置", "主题", "工作区", "关于"],
      run: () => {
        deps.openSettings();
      },
    },
  ]);
  return { table, items: table.items(GLOBAL_COMMAND_IDS) };
}

export interface PaletteCommandEntry extends PaletteCommand {
  run(): Promise<void>;
}

export interface PaletteCommandSources {
  noteActions: ActionTable<NoteActionContext>;
  globalCommands: ActionTable<GlobalCommandContext>;
  activeTarget: NoteTarget | null;
}

function paletteMeta(item: ActionItem): PaletteCommand {
  return {
    id: item.id,
    label: item.label,
    category: item.category ?? "命令",
    ...(item.keywords === undefined ? {} : { keywords: item.keywords }),
  };
}

/**
 * 把 shell 动作表的元数据拼成命令面板要的纯命令列表。
 * 笔记动作只在有当前页时出现并作用于当前页；保存命令没有当前页时也不出现。
 */
export function buildPaletteCommands(sources: PaletteCommandSources): PaletteCommandEntry[] {
  const active = sources.activeTarget;
  const activeKey = active === null ? null : noteKey(active);
  const commands: PaletteCommandEntry[] = [];
  for (const item of sources.globalCommands.all()) {
    if ((item.id === "save" || item.id === "locate-active") && active === null) {
      continue;
    }
    commands.push({
      ...paletteMeta(item),
      run: async () => {
        await sources.globalCommands.run(item.id, { activeKey, activeTarget: active });
      },
    });
  }
  if (active !== null) {
    for (const item of sources.noteActions.all()) {
      commands.push({
        ...paletteMeta(item),
        run: async () => {
          await sources.noteActions.run(item.id, { target: active });
        },
      });
    }
  }
  return commands;
}
