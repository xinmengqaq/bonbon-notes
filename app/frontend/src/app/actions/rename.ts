import type { NoteCache } from "../../api/cache.ts";
import type { AutosaveStore } from "../../features/autosave/store.ts";
import type { Outcome } from "../../shared/call.ts";
import { messageOf, renameFolderInspectMessageOf } from "../../shared/errors.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type {
  InspectFolderData,
  MovedItem,
  NoteRef,
  NoteTarget,
  RenameFolderData,
} from "../../shared/types.ts";
import { flushAffectedTargets, pathWithinFolder } from "./batch-save.ts";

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
