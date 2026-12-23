import type { NoteCache } from "../../api/cache.ts";
import type { AutosaveStore } from "../../features/autosave/store.ts";
import type { FormStore } from "../../features/form/store.ts";
import { LIBRARY_MENU_ITEMS } from "../../features/library/menu.ts";
import { createActionTable } from "../../features/shell/actions.ts";
import type { ActionItem, ActionTable } from "../../features/shell/actions.ts";
import type { Failed, Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { DuplicateItemsData, Note, NoteTarget } from "../../shared/types.ts";
import { flushAffectedTargets, noteTitleOf } from "./batch-save.ts";

/** 页面「更多」与右键菜单共用的笔记动作 id；后端 OpenNoteMenu 仍返回这三个字符串。 */
export const NOTE_ACTION_IDS = ["edit", "duplicate", "delete"] as const;

export interface NoteActionContext {
  target: NoteTarget;
}

/** 失败出口由组合根注入：2008 确认框，其余 Toast。 */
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
