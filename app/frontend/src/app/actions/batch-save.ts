import type { NoteCache } from "../../api/cache.ts";
import type { AutosaveStore, TargetSaveResult } from "../../features/autosave/store.ts";
import { messageOf } from "../../shared/errors.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";

interface FlushTargetDeps {
  api: {
    resolveTarget?(target: NoteTarget): NoteTarget;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
}

export interface FlushedTarget {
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
export async function flushTargetBeforeBatch(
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
export async function flushAffectedTargets(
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

export function noteTitleOf(
  cache: Pick<NoteCache, "getTarget"> | undefined,
  target: NoteTarget,
): string {
  const title = cache?.getTarget({ id: target.id, path: target.path })?.title.trim() ?? "";
  return title === "" ? "没有标题" : title;
}

export function pathWithinFolder(path: string, folder: string): boolean {
  return folder !== "" && path.startsWith(`${folder}/`);
}
