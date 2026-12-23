import type { AppliedChange, Events } from "../api/events.ts";
import type { AutosaveStore } from "../features/autosave/store.ts";
import type { EditorStore } from "../features/editor/store.ts";
import type { ImageStore } from "../features/image/store.ts";
import type { WorkspaceStore } from "../features/workspace/store.ts";
import { remapDisplayedMediaPaths } from "../features/image/url.ts";
import type { MediaPathMove } from "../features/image/url.ts";
import { noteKey, targetOfNote } from "../shared/target.ts";
import type { NoteRef, NoteTarget } from "../shared/types.ts";

/** App.tsx 传给外部改动编排的几个模块；只取用得到的方法，测试可以传真 store。 */
export interface ExternalChangeDeps {
  events: Pick<Events, "start">;
  autosave: Pick<
    AutosaveStore,
    "phaseOf" | "acceptExternal" | "forget" | "retarget" | "rename" | "observeExternal"
  >;
  editor: Pick<EditorStore, "hasDraft" | "setBody" | "forget" | "rename">;
  image: Pick<ImageStore, "toDisplay"> &
    Partial<Pick<ImageStore, "cancelTarget" | "retarget" | "forgetPath">>;
  workspace: Pick<WorkspaceStore, "get" | "close" | "rename">;
  leaveEditor(): void;
  prepareBody(ref: NoteRef): void;
  /** 每条当前代际的 watch 事件之后通知根层重取目录列表（外部空文件夹变化本身不产生事件）。 */
  onWatchEvent?: () => void;
}

/**
 * 把 api/events.ts 已经更新进副本的外部改动带到编辑器、页签与自动保存。
 * 路径按目标身份（path + id）区分：removed 只关闭被删路径，不误伤同 id 的幸存副本；
 * updated 带 previousPath 时只迁移该旧路径的页签与草稿；同路径换身份不猜配对，关掉旧页签但保留草稿。
 * 有未保存草稿的笔记（phase 不是 saved）不会让外部正文盖掉编辑器；
 * 外部只改了路径/元数据（draftKept）时也不碰草稿与自动保存基线。
 */
export function startExternalChanges(deps: ExternalChangeDeps): () => void {
  return deps.events.start({
    hasDraft: (ref) => deps.autosave.phaseOf(noteKey(ref)) !== "saved",
    onApplied: (change) => applyChange(change, deps),
    onDraftConflict: (ref, disk) => {
      if (disk === null) {
        // 文件已在外部消失：即使草稿保留，该目标的在途图片任务也不能再发写请求或结算。
        deps.image.cancelTarget?.(ref);
      }
      deps.autosave.observeExternal(ref, disk);
    },
    ...(deps.onWatchEvent === undefined ? {} : { onEvent: deps.onWatchEvent }),
  });
}

function closeTarget(ref: NoteRef, deps: ExternalChangeDeps): void {
  const key = noteKey(ref);
  const activeKey = deps.workspace.get().active;
  const wasActive = activeKey !== null && noteKey(activeKey) === key;
  deps.workspace.close(key);
  if (!wasActive) {
    return;
  }
  deps.leaveEditor();
  const next = deps.workspace.get().active;
  if (next !== null) {
    deps.prepareBody(next);
  }
}

function hasOpenTab(ref: NoteRef, deps: ExternalChangeDeps): boolean {
  const key = noteKey(ref);
  return deps.workspace.get().tabs.some((tab) => noteKey(tab) === key);
}

/** 根层本地改名/外部改名的共同迁移：页签、草稿与自动保存目标一起换到新路径键。 */
export interface TargetMigrationDeps {
  workspace: Pick<WorkspaceStore, "rename">;
  editor: Pick<EditorStore, "rename">;
  autosave: Pick<AutosaveStore, "rename">;
  image?: Partial<Pick<ImageStore, "retarget">>;
}

export function migrateTargetPath(
  previous: NoteRef,
  next: NoteTarget,
  deps: TargetMigrationDeps,
): void {
  deps.workspace.rename(previous, next);
  deps.editor.rename(previous, next);
  deps.autosave.rename(previous, next);
  deps.image?.retarget?.(previous, next);
}

export interface DraftImageRemapDeps {
  workspace: Pick<WorkspaceStore, "get">;
  editor: Pick<EditorStore, "hasDraft" | "bodyOf" | "setBody">;
}

/**
 * 文件夹移动/重命名后同步已打开草稿里指向夹内资源的显示地址；
 * 只改协议地址、不动正文内容，未打开的笔记由新路径重新显示。
 */
export function remapOpenDraftImages(
  moves: readonly MediaPathMove[],
  deps: DraftImageRemapDeps,
): void {
  if (moves.length === 0) {
    return;
  }
  for (const tab of deps.workspace.get().tabs) {
    if (!deps.editor.hasDraft(tab)) {
      continue;
    }
    const body = deps.editor.bodyOf(tab);
    const next = remapDisplayedMediaPaths(body, moves);
    if (next !== body) {
      deps.editor.setBody(tab, next);
    }
  }
}

function applyChange(change: AppliedChange, deps: ExternalChangeDeps): void {
  if (change.kind === "removed") {
    const ref: NoteRef = { id: change.id, path: change.path };
    deps.autosave.forget(noteKey(ref));
    deps.image.cancelTarget?.(ref);
    deps.image.forgetPath?.(ref.path);
    deps.editor.forget(ref);
    closeTarget(ref, deps);
    return;
  }
  const note = change.note;
  const target = targetOfNote(note);
  const ref: NoteRef = { id: note.id, path: note.path };

  if (change.kind === "added") {
    if (change.previousId !== undefined) {
      // 同路径换了身份：旧页签失效关闭，旧草稿保留在旧身份键下，不迁给新文件。
      const oldRef: NoteRef = { id: change.previousId, path: note.path };
      deps.autosave.forget(noteKey(oldRef));
      deps.image.cancelTarget?.(oldRef);
      closeTarget(oldRef, deps);
    }
    return;
  }

  if (change.previousId !== undefined) {
    const oldRef: NoteRef = { id: change.previousId, path: note.path };
    deps.autosave.forget(noteKey(oldRef));
    deps.image.cancelTarget?.(oldRef);
    closeTarget(oldRef, deps);
    return;
  }

  if (change.previousPath !== undefined) {
    applyRenameWithBody(change.previousPath, target, note.body, change.draftKept, deps);
    return;
  }

  if (change.draftKept) {
    deps.image.retarget?.(ref, target);
    deps.autosave.retarget(target);
    return;
  }
  if (hasOpenTab(ref, deps) || deps.editor.hasDraft(ref)) {
    deps.editor.setBody(ref, deps.image.toDisplay(note.body, note.path));
  }
  deps.autosave.acceptExternal(target, note.body);
}

function applyRenameWithBody(
  previousPath: string,
  target: NoteTarget,
  body: string,
  draftKept: boolean,
  deps: ExternalChangeDeps,
): void {
  const previous: NoteRef = { id: target.id, path: previousPath };
  const next: NoteRef = { id: target.id, path: target.path };
  migrateTargetPath(previous, target, deps);
  if (draftKept) {
    return;
  }
  if (hasOpenTab(next, deps) || deps.editor.hasDraft(next)) {
    deps.editor.setBody(next, deps.image.toDisplay(body, target.path));
  }
  deps.autosave.acceptExternal(target, body);
}
