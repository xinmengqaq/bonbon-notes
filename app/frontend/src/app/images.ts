/*
 * 根层图片编排：上传完成后只在任务仍有效、会话未换且目标仍在时通知自动保存并提示阻塞原因；
 * 编辑器草稿变化时触发“编辑器已释放且不再被任何草稿引用”的预览回收。
 * 只由 App.tsx 调用；业务规则留在图片与编辑器 store，这里只做跨模块接线。
 */
import type { ImageDraft } from "md-blockkit";
import type { NoteCache } from "../api/cache.ts";
import type { AutosaveStore } from "../features/autosave/store.ts";
import type { EditorStore } from "../features/editor/store.ts";
import type { ImageStore, ImageUploadStatus } from "../features/image/store.ts";
import type { NoteRef, NoteTarget } from "../shared/types.ts";
import { mediaUrlMatches } from "../features/image/url.ts";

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

const PLACEHOLDER_SELECTOR = ".block-editor__image-placeholder";
const PLACEHOLDER_URL_SELECTOR = ".block-editor__image-placeholder-url";
const PLACEHOLDER_ACTIONS_SELECTOR = ".block-editor__image-placeholder-actions";
/** 仅加到 DOM src 上的刷新令牌：后端按路径取图忽略查询串，也不会写回正文。 */
const MEDIA_REFRESH_PARAM = "_bonbon_media";

let refreshSeq = 0;

function mediaTokenOf(src: string): string | null {
  const hashIndex = src.indexOf("#");
  const beforeHash = hashIndex < 0 ? src : src.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  if (queryIndex < 0) {
    return null;
  }
  for (const part of beforeHash.slice(queryIndex + 1).split("&")) {
    const equals = part.indexOf("=");
    if (equals >= 0 && part.slice(0, equals) === MEDIA_REFRESH_PARAM) {
      return part.slice(equals + 1);
    }
  }
  return null;
}

/** 保留原查询串和片段，只替换内部刷新令牌，让浏览器重新按 ETag/no-cache 请求当前根下的图。 */
function cacheBustedMediaUrl(src: string, token: number): string {
  const hashIndex = src.indexOf("#");
  const hash = hashIndex < 0 ? "" : src.slice(hashIndex);
  const beforeHash = hashIndex < 0 ? src : src.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf("?");
  const path = queryIndex < 0 ? beforeHash : beforeHash.slice(0, queryIndex);
  const query = queryIndex < 0 ? "" : beforeHash.slice(queryIndex + 1);
  const params = query
    .split("&")
    .filter((part) => part !== "" && !part.startsWith(`${MEDIA_REFRESH_PARAM}=`));
  params.push(`${MEDIA_REFRESH_PARAM}=${token}`);
  return `${path}?${params.join("&")}${hash}`;
}

/**
 * 外部图片变化后刷新当前页面里指向该库内路径的显示，不改编辑器正文、草稿基线或撤销历史。
 * 能重试的失败占位符直接触发重试；没有重试按钮的占位符（阅读模式下隐藏）返回 true，
 * 由调用方临时切到可重试的编辑渲染后再刷一次。刷新令牌只改 DOM src，不写回正文。
 */
export function refreshDisplayedMedia(
  root: ParentNode | null,
  path: string,
  token = (refreshSeq += 1),
): boolean {
  if (root === null || path === "") {
    return false;
  }
  let needsEdit = false;
  for (const placeholder of root.querySelectorAll(PLACEHOLDER_SELECTOR)) {
    const url = placeholder.querySelector(PLACEHOLDER_URL_SELECTOR)?.textContent;
    if (typeof url !== "string" || url === "" || !mediaUrlMatches(url, path)) {
      continue;
    }
    const actions = placeholder.querySelector(PLACEHOLDER_ACTIONS_SELECTOR);
    if (actions === null) {
      needsEdit = true;
      continue;
    }
    // md-blockkit 0.2.4 有 url 时占位操作第一个按钮是重试；点击只重置失败状态，不改正文。
    actions.querySelector("button")?.click();
  }
  for (const image of root.querySelectorAll("img")) {
    const src = image.getAttribute("src");
    if (
      src === null ||
      !mediaUrlMatches(src, path) ||
      mediaTokenOf(src) === String(token)
    ) {
      continue;
    }
    image.setAttribute("src", cacheBustedMediaUrl(src, token));
  }
  return needsEdit;
}
