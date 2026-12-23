import type { NoteCache } from "../../api/cache.ts";
import type { AutosaveStore } from "../../features/autosave/store.ts";
import type { EditorStore } from "../../features/editor/store.ts";
import type { ImageStore } from "../../features/image/store.ts";
import type { WorkspaceStore } from "../../features/workspace/store.ts";
import type { Failed, Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type {
  DeleteItemTarget,
  DeleteItemsData,
  DeletedItem,
  Note,
  NoteRef,
  NoteTarget,
} from "../../shared/types.ts";
import type { ReportFailure } from "./notes.ts";
import { flushTargetBeforeBatch, flushAffectedTargets, noteTitleOf, pathWithinFolder } from "./batch-save.ts";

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
  const saved = deps.api.cache?.confirmed?.(ref) ?? deps.api.cache?.getTarget(ref);
  return {
    key: pre.key,
    target: pre.target,
    preserved: saved?.body === undefined ? undefined : saved,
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
