import type { NoteCache } from "../../api/cache.ts";
import { mergeDeleteSelection } from "../../features/library/operations.ts";
import type { SelectionItem } from "../../features/library/selection.ts";
import { folderPathLabel } from "../../features/library/tree.ts";
import type { Failed, Outcome } from "../../shared/call.ts";
import { folderDeleteMessageOf } from "../../shared/errors.ts";
import { targetOfNote } from "../../shared/target.ts";
import type { DeletedItem, InspectFolderData, NoteTarget } from "../../shared/types.ts";
import type { RemoveTargetsDeps } from "./delete.ts";
import { removeTargets } from "./delete.ts";
import { noteTitleOf } from "./batch-save.ts";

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
