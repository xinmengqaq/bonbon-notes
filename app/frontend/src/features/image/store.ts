import { releaseImageDraft } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { imageUrls, mediaUrl, toDiskBody, toDisplayBody } from "./url.ts";

/** 一张刚插进正文的图的落盘状态；previewUrl 是 md-blockkit 给的临时 blob 地址。 */
type Upload =
  | { status: "uploading" }
  | { status: "done"; rel: string }
  | { status: "failed"; message: string };

export interface ImageStoreDeps {
  /** SaveImage：把 base64 落盘，返回相对路径。 */
  saveImage(id: string, data: string): Promise<Outcome<string>>;
  /** 默认 FileReader 读成 base64；测试注入假的。 */
  readBlob?(blob: Blob): Promise<string>;
}

export interface ImageStore {
  /** 编辑器要用的草稿表：重新裁剪时按 url 找原图。 */
  drafts(): ReadonlyMap<string, ImageDraft>;
  subscribe(listener: () => void): () => void;
  /** 同步记下草稿，再读 blob、发 SaveImage；结果只能由订阅者通过别的方法看到。 */
  upload(noteId: string, draft: ImageDraft): Promise<void>;
  /** 正文里不再需要这张草稿的预览地址了；释放对象 URL。 */
  release(previewUrl: string): void;
  /** 换工作区/解绑时丢掉全部草稿并释放对象 URL；迟到的上传结果不再写回。 */
  dispose(): void;
  /** 进编辑器前：相对图片地址换协议地址。 */
  toDisplay(body: string): string;
  /** 落盘前：协议地址与 blob 换回相对路径；有没上传完的 blob 时返回 null。 */
  toDisk(body: string): string | null;
  /** 正文为什么不能存；没有阻塞时返回 null（上传中不算阻塞）。 */
  blockedReason(body: string): string | null;
  /** 封面相对路径换协议地址；目录、页签、弹窗共用。 */
  coverUrl(cover: string): string;
}

const UNKNOWN_DRAFT = "这张图片还没存好，删掉它再试";

function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("read failed"));
        return;
      }
      const comma = reader.result.indexOf(",");
      resolve(comma < 0 ? reader.result : reader.result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/**
 * 正文插图的草稿与上传。磁盘上只认相对路径：
 * 没上传完的 blob 不进正文落盘，上传失败时给出一句能显示在保存失败框里的原因。
 */
export function createImageStore(deps: ImageStoreDeps): ImageStore {
  const readBlob = deps.readBlob ?? readAsBase64;
  const drafts = new Map<string, ImageDraft>();
  const uploads = new Map<string, Upload>();
  const listeners = new Set<() => void>();
  /** 每次通知换一份新 Map：useSyncExternalStore 靠快照身份判断要不要重画。 */
  let snapshot: ReadonlyMap<string, ImageDraft> = new Map();

  function notify(): void {
    snapshot = new Map(drafts);
    for (const listener of listeners) {
      listener();
    }
  }

  /** 草稿已经释放（用户删图或关窗）时忽略迟到的上传结果，别把地址记回来。 */
  function settle(previewUrl: string, upload: Upload): void {
    if (!drafts.has(previewUrl)) {
      return;
    }
    uploads.set(previewUrl, upload);
    notify();
  }

  return {
    drafts() {
      return snapshot;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    async upload(noteId, draft) {
      drafts.set(draft.previewUrl, draft);
      uploads.set(draft.previewUrl, { status: "uploading" });
      notify();

      let data: string;
      try {
        data = await readBlob(draft.uploadBlob);
      } catch {
        settle(draft.previewUrl, { status: "failed", message: messageOf(3003) });
        return;
      }

      let outcome: Outcome<string>;
      try {
        outcome = await deps.saveImage(noteId, data);
      } catch {
        settle(draft.previewUrl, { status: "failed", message: messageOf(undefined) });
        return;
      }
      if (!outcome.ok) {
        settle(draft.previewUrl, { status: "failed", message: outcome.message });
        return;
      }
      if (typeof outcome.data !== "string" || outcome.data === "") {
        settle(draft.previewUrl, { status: "failed", message: messageOf(undefined) });
        return;
      }
      settle(draft.previewUrl, { status: "done", rel: outcome.data });
    },

    release(previewUrl) {
      const draft = drafts.get(previewUrl);
      if (draft === undefined) {
        return;
      }
      drafts.delete(previewUrl);
      uploads.delete(previewUrl);
      releaseImageDraft(draft);
      notify();
    },

    dispose() {
      if (drafts.size === 0) {
        uploads.clear();
        return;
      }
      for (const draft of drafts.values()) {
        releaseImageDraft(draft);
      }
      drafts.clear();
      uploads.clear();
      notify();
    },

    toDisplay(body) {
      return toDisplayBody(body);
    },

    toDisk(body) {
      return toDiskBody(body, (url) => {
        const upload = uploads.get(url);
        return upload?.status === "done" ? upload.rel : undefined;
      });
    },

    blockedReason(body) {
      for (const item of imageUrls(body)) {
        if (!item.url.startsWith("blob:")) {
          continue;
        }
        const upload = uploads.get(item.url);
        if (upload === undefined) {
          return UNKNOWN_DRAFT;
        }
        if (upload.status === "failed") {
          return upload.message;
        }
      }
      return null;
    },

    coverUrl(cover) {
      return mediaUrl(cover);
    },
  };
}
