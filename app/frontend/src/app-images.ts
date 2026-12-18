/*
 * 根层图片编排：上传完成后只在任务仍有效、会话未换且目标仍在时通知自动保存并提示阻塞原因；
 * 编辑器草稿变化时触发“编辑器已释放且不再被任何草稿引用”的预览回收。
 * 只由 app.tsx 调用；业务规则留在图片与编辑器 store，这里只做跨模块接线。
 */
import type { ImageDraft } from "md-blockkit";
import type { NoteCache } from "./api/cache.ts";
import type { AutosaveStore } from "./features/autosave/store.ts";
import type { EditorStore } from "./features/editor/store.ts";
import type { ImageStore, ImageUploadStatus } from "./features/image/store.ts";
import type { NoteRef, NoteTarget } from "./shared/types.ts";

export interface ImageUploadDeps {
  image: Pick<ImageStore, "upload" | "blockedReason" | "isDisposed">;
  editor: Pick<EditorStore, "bodyOf">;
  autosave: Pick<AutosaveStore, "touch">;
  cache: Pick<NoteCache, "confirmed">;
  resolveTarget(target: NoteTarget): NoteTarget;
  /** 发起上传的会话是否仍是当前会话。 */
  isCurrentSession(): boolean;
  showError(message: string): void;
}

export const IMAGE_SAVE_ERROR_PREFIX = "图片没能存进文件夹：";

/**
 * 图片落盘后的根层处理：ignored、换会话或目标已不存在都不推进自动保存、不弹提示；
 * 仍有效的失败/完成才用当前确认目标的版本通知自动保存，并显示保存阻塞原因。
 */
export async function uploadImageDraft(
  target: NoteTarget,
  draft: ImageDraft,
  deps: ImageUploadDeps,
): Promise<ImageUploadStatus> {
  const status = await deps.image.upload(target, draft);
  if (status === "ignored") {
    return status;
  }
  if (!deps.isCurrentSession() || deps.image.isDisposed()) {
    return "ignored";
  }
  const resolved = deps.resolveTarget(target);
  const current = deps.cache.confirmed({ id: resolved.id, path: resolved.path });
  if (current === undefined) {
    return "ignored";
  }
  const saveTarget: NoteTarget = { id: current.id, path: current.path, baseMtime: current.mtime };
  deps.autosave.touch(saveTarget);
  const reason = deps.image.blockedReason(deps.editor.bodyOf(saveTarget));
  if (reason !== null) {
    deps.showError(`${IMAGE_SAVE_ERROR_PREFIX}${reason}`);
  }
  return status;
}

/**
 * 编辑器草稿每次变化都可能让“编辑器已释放”的预览变成无人引用；只做订阅接线。
 * 带当前页目标时同时把当前显示正文里重新出现的预览标记为待释放，避免沿用旧的释放回调提前回收。
 */
export function startImageCleanup(
  editor: Pick<EditorStore, "subscribe"> & Partial<Pick<EditorStore, "bodyOf">>,
  image: Pick<ImageStore, "cleanupReleased"> & Partial<Pick<ImageStore, "syncEditorBody">>,
  activeRef: NoteRef | null = null,
): () => void {
  const sync = () => {
    if (activeRef !== null) {
      const body = editor.bodyOf?.(activeRef);
      if (body !== undefined) {
        image.syncEditorBody?.(body);
      }
    }
    image.cleanupReleased();
  };
  sync();
  return editor.subscribe(sync);
}
