import { releaseImageDraft } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { NoteRef, NoteTarget } from "../../shared/types.ts";
import { imageUrls, mediaUrl, toDiskBodyAt, toDisplayBodyAt } from "./url.ts";

/** 一次上传的结算状态；ignored 表示任务已失效，调用方不能据此通知自动保存或提示错误。 */
export type ImageUploadStatus = "done" | "failed" | "ignored";

type TaskStatus = "uploading" | "done" | "failed";

type SettleResult =
  | { status: "done"; rel: string }
  | { status: "failed"; code: number; message: string };

/** 上传任务有自己的令牌与状态，与草稿/预览解耦；迟到回调必须确认自己仍是当前任务。 */
interface UploadTask {
  token: number;
  previewUrl: string;
  /** 当前有效的目标证据（初始为上传捕获的目标）；显式改名/元数据事件通过 retarget 推进。 */
  target: NoteTarget;
  status: TaskStatus;
  rel: string | null;
  code: number;
  message: string;
  cancelled: boolean;
}

interface PreviewRecord {
  draft: ImageDraft;
  /** 这个预览归属的笔记目标；显式改名/另存/元数据事件同步推进。 */
  target: NoteTarget;
  task: UploadTask | null;
  /** md-blockkit 当前实例（含撤销/重做历史）已回调不再引用；释放要等它或会话销毁。 */
  editorReleased: boolean;
}

export interface ImageStoreDeps {
  /** SaveImage：把 base64 落盘到捕获的目标，返回相对路径。 */
  saveImage(target: NoteTarget, data: string): Promise<Outcome<string>>;
  /** 默认 FileReader 读成 base64；测试注入假的。 */
  readBlob?(blob: Blob): Promise<string>;
  /** 把旧目标解析到本会话最近一次本地成功写入的路径/版本；用于有效性判断和取消匹配。 */
  resolveTarget?(target: NoteTarget): NoteTarget;
  /** 所属笔记是否仍是本会话当前确认的目标；默认视为存在。 */
  targetValid?(target: NoteTarget): boolean;
  /** 任一编辑器草稿是否仍引用这个预览地址；默认没有引用。 */
  previewReferenced?(previewUrl: string): boolean;
}

export interface ImageStore {
  /** 编辑器要用的草稿表：重新裁剪时按 url 找原图。 */
  drafts(): ReadonlyMap<string, ImageDraft>;
  subscribe(listener: () => void): () => void;
  /** 同步记下草稿，再读 blob、发 SaveImage；目标在发起上传时捕获，结果只由订阅者和返回值看到。 */
  upload(target: NoteTarget, draft: ImageDraft): Promise<ImageUploadStatus>;
  /** 宿主确认完全不再引用时强制释放预览地址；编辑器回调走 markEditorReleased。 */
  release(previewUrl: string): void;
  /** md-blockkit 的 onImageDraftRelease：当前实例连同撤销/重做历史都不再引用这个预览。 */
  markEditorReleased(previewUrl: string): void;
  /** 编辑器草稿变化后，回收已由编辑器释放且不再被任何草稿引用的预览。 */
  cleanupReleased(): void;
  /** 当前显示的页面又引用了某个预览（例如切回仍有草稿的页签）：重新等下一次释放回调。 */
  syncEditorBody(body: string): void;
  /** 删除/外部移除/放弃时只取消属于该目标的在途任务，保留完成/失败状态并按引用规则回收。 */
  cancelTarget(target: NoteRef): void;
  /** 同一身份改名/另存：同步记录与任务目标路径/版本，并迁移原引用映射；不清完成或失败状态。 */
  retarget(previous: NoteRef, next: NoteTarget): void;
  /** 文件确实移除/放弃后清掉该笔记路径的原引用映射。 */
  forgetPath(path: string): void;
  /** 换工作区/解绑时丢掉全部草稿并释放对象 URL；迟到的上传结果不再写回。 */
  dispose(): void;
  /** 会话已销毁：旧上传的迟到回调据此不再触碰任何页面状态。 */
  isDisposed(): boolean;
  /** 进编辑器前：相对图片按这篇笔记的目录解析成协议地址；缺 path 时按库根。 */
  toDisplay(body: string, path?: string): string;
  /** 落盘前：协议地址与 blob 换回相对路径；外部引用优先还原原引用；有没上传完的 blob 时返回 null。 */
  toDisk(body: string, path?: string): string | null;
  /** 正文为什么不能存；没有阻塞时返回 null（上传中不算阻塞）。 */
  blockedReason(body: string): string | null;
  /** 正文阻塞原因与错误码；上传中没有阻塞（有空位返回 null），用于保存失败按码处理。 */
  blockedFailure(body: string): { code: number; message: string } | null;
  /** 封面相对路径换协议地址；目录、页签、弹窗共用。 */
  coverUrl(cover: string): string;
}

const UNKNOWN_DRAFT = "这张图片还没存好，删掉它再试";

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** 成功响应只能是库内相对路径：拒绝协议地址、绝对路径、反斜杠与路径穿越。 */
function isRelativeMediaPath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value !== value.trim()) {
    return false;
  }
  if (hasControlChar(value) || value.includes("\\")) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/")) {
    return false;
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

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

/** 从保存结果里取失败码与文案；形状不对按桥失败处理。 */
function failureOf(value: unknown): { code: number; message: string } {
  if (value !== null && typeof value === "object") {
    const raw = value as { code?: unknown; message?: unknown };
    const code = typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : 0;
    if (typeof raw.message === "string" && raw.message !== "") {
      return { code, message: raw.message };
    }
    return { code, message: messageOf(code) };
  }
  return { code: 0, message: messageOf(undefined) };
}

function failureCodeOf(value: unknown): number | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const raw = value as { ok?: unknown; code?: unknown };
  if (raw.ok === true) {
    return null;
  }
  return typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : 0;
}

function sameTarget(a: NoteTarget, b: NoteTarget): boolean {
  return a.id === b.id && a.path === b.path && a.baseMtime === b.baseMtime;
}

/**
 * 正文插图的草稿与上传。磁盘上只认相对路径：
 * 没上传完的 blob 不进正文落盘，上传失败时给出一句能显示在保存失败框里的原因。
 */
export function createImageStore(deps: ImageStoreDeps): ImageStore {
  const readBlob = deps.readBlob ?? readAsBase64;
  const records = new Map<string, PreviewRecord>();
  /** 按笔记路径存“显示协议地址 → 去重后的不同原外部引用列表”；按出现顺序消费，超出复用最后原引用。 */
  const originalsByPath = new Map<string, Map<string, string[]>>();
  const listeners = new Set<() => void>();
  let disposed = false;
  let taskSeq = 0;
  /** 每次通知换一份新 Map：useSyncExternalStore 靠快照身份判断要不要重画。 */
  let snapshot: ReadonlyMap<string, ImageDraft> = new Map();

  function notify(): void {
    const next = new Map<string, ImageDraft>();
    for (const [previewUrl, record] of records) {
      next.set(previewUrl, record.draft);
    }
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function sameRef(a: NoteRef, b: NoteRef): boolean {
    return a.id === b.id && a.path === b.path;
  }

  function resolveTarget(target: NoteTarget): NoteTarget {
    return deps.resolveTarget?.(target) ?? target;
  }

  function targetValid(target: NoteTarget): boolean {
    return deps.targetValid?.(target) ?? true;
  }

  function previewReferenced(previewUrl: string): boolean {
    return deps.previewReferenced?.(previewUrl) === true;
  }

  function isTaskActive(task: UploadTask): boolean {
    if (disposed || task.cancelled) {
      return false;
    }
    const current = records.get(task.previewUrl);
    return current !== undefined && current.task === task && current.task.token === task.token;
  }

  function cancelTask(record: PreviewRecord): void {
    if (record.task !== null) {
      record.task.cancelled = true;
      record.task = null;
    }
  }

  /** 移掉一条预览并释放对象 URL；调用方保证不会重复进入（记录已删除）。 */
  function dropPreview(previewUrl: string): boolean {
    const record = records.get(previewUrl);
    if (record === undefined) {
      return false;
    }
    records.delete(previewUrl);
    cancelTask(record);
    releaseImageDraft(record.draft);
    return true;
  }

  /** 只回收编辑器已经回调释放且所有编辑器草稿都不再引用的预览。 */
  function reclaimReleased(): void {
    let changed = false;
    for (const previewUrl of [...records.keys()]) {
      const record = records.get(previewUrl);
      if (record === undefined || !record.editorReleased || previewReferenced(previewUrl)) {
        continue;
      }
      if (dropPreview(previewUrl)) {
        changed = true;
      }
    }
    if (changed) {
      notify();
    }
  }

  /**
   * 结算一次上传：任务已释放、被替换、换库或取消时忽略；仍活动的任务若目标已失效，
   * 一律结算为缺失失败，不能残留 uploading 或写成 done。
   */
  function settle(task: UploadTask, result: SettleResult): ImageUploadStatus {
    if (!isTaskActive(task)) {
      return "ignored";
    }
    const effective: SettleResult = targetValid(task.target)
      ? result
      : { status: "failed", code: 1001, message: messageOf(1001) };
    task.status = effective.status;
    if (effective.status === "done") {
      task.rel = effective.rel;
      task.code = 0;
      task.message = "";
    } else {
      task.rel = null;
      task.code = effective.code;
      task.message = effective.message;
    }
    notify();
    return effective.status;
  }

  function settleMissing(task: UploadTask): ImageUploadStatus {
    return settle(task, { status: "failed", code: 1001, message: messageOf(1001) });
  }

  function blockedOf(body: string): { code: number; message: string } | null {
    for (const item of imageUrls(body)) {
      if (!item.url.startsWith("blob:")) {
        continue;
      }
      const task = records.get(item.url)?.task ?? null;
      if (task === null) {
        return { code: 0, message: UNKNOWN_DRAFT };
      }
      if (task.status === "failed") {
        return { code: task.code, message: task.message };
      }
    }
    return null;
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

    async upload(target, draft) {
      if (disposed) {
        return "ignored";
      }
      const captured: NoteTarget = { ...target };
      const previous = records.get(draft.previewUrl);
      if (previous !== undefined && previous.task !== null) {
        // 同一预览重新上传：旧任务失去当前令牌，迟到回包不得覆盖新任务。
        previous.task.cancelled = true;
      }
      taskSeq += 1;
      const task: UploadTask = {
        token: taskSeq,
        previewUrl: draft.previewUrl,
        target: captured,
        status: "uploading",
        rel: null,
        code: 0,
        message: "",
        cancelled: false,
      };
      records.set(draft.previewUrl, {
        draft,
        target: { ...captured },
        task,
        editorReleased: false,
      });
      notify();

      let data: string;
      try {
        data = await readBlob(draft.uploadBlob);
      } catch {
        return settle(task, { status: "failed", code: 3003, message: messageOf(3003) });
      }
      if (!isTaskActive(task)) {
        return "ignored";
      }
      if (!targetValid(task.target)) {
        return settleMissing(task);
      }

      const callSave = async (target: NoteTarget): Promise<{ threw: boolean; value?: unknown }> => {
        try {
          return { threw: false, value: await deps.saveImage(target, data) };
        } catch {
          return { threw: true };
        }
      };

      let sent: NoteTarget = { ...task.target };
      let outcome = await callSave(sent);
      let retried = false;
      for (;;) {
        if (!isTaskActive(task)) {
          return "ignored";
        }
        if (!targetValid(task.target)) {
          return settleMissing(task);
        }
        if (
          !retried &&
          !outcome.threw &&
          failureCodeOf(outcome.value) === 2004 &&
          !sameTarget(sent, task.target)
        ) {
          // 请求期间外部只改了元数据/改名并经 retarget 推进目标：用当前证据重试一次。
          retried = true;
          sent = { ...task.target };
          outcome = await callSave(sent);
          continue;
        }
        break;
      }
      if (outcome.threw) {
        return settle(task, { status: "failed", code: 0, message: messageOf(undefined) });
      }
      const result = outcome.value;
      if (result === null || typeof result !== "object") {
        return settle(task, { status: "failed", code: 0, message: messageOf(undefined) });
      }
      const raw = result as { ok?: unknown; data?: unknown; code?: unknown; message?: unknown };
      if (raw.ok !== true) {
        const failure = failureOf(raw);
        return settle(task, { status: "failed", code: failure.code, message: failure.message });
      }
      if (!isRelativeMediaPath(raw.data)) {
        return settle(task, { status: "failed", code: 0, message: messageOf(undefined) });
      }
      return settle(task, { status: "done", rel: raw.data });
    },

    release(previewUrl) {
      if (dropPreview(previewUrl)) {
        notify();
      }
    },

    markEditorReleased(previewUrl) {
      const record = records.get(previewUrl);
      if (record === undefined) {
        return;
      }
      record.editorReleased = true;
      reclaimReleased();
    },

    cleanupReleased() {
      reclaimReleased();
    },

    syncEditorBody(body) {
      if (disposed) {
        return;
      }
      const referenced = new Set(imageUrls(body).map((item) => item.url));
      for (const [previewUrl, record] of records) {
        if (record.editorReleased && referenced.has(previewUrl)) {
          record.editorReleased = false;
        }
      }
    },

    cancelTarget(target) {
      for (const record of records.values()) {
        const owner = resolveTarget(record.target);
        if (!sameRef(owner, target)) {
          continue;
        }
        if (record.task !== null && record.task.status === "uploading") {
          // 只取消读图/保存中的任务；已完成映射或失败原因必须保留给保留草稿/另存使用。
          cancelTask(record);
        }
      }
      reclaimReleased();
    },

    retarget(previous, next) {
      if (disposed) {
        return;
      }
      if (previous.path !== next.path) {
        const moved = originalsByPath.get(previous.path);
        if (moved !== undefined) {
          originalsByPath.delete(previous.path);
          originalsByPath.set(next.path, moved);
        }
      }
      for (const record of records.values()) {
        if (!sameRef(record.target, previous) && !sameRef(resolveTarget(record.target), previous)) {
          continue;
        }
        record.target = { ...next };
        if (record.task !== null) {
          record.task.target = { ...next };
        }
      }
    },

    forgetPath(path) {
      originalsByPath.delete(path);
    },

    dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      originalsByPath.clear();
      if (records.size === 0) {
        return;
      }
      for (const record of records.values()) {
        cancelTask(record);
        releaseImageDraft(record.draft);
      }
      records.clear();
      notify();
    },

    isDisposed() {
      return disposed;
    },

    toDisplay(body, path = "") {
      const next = new Map<string, string[]>();
      const shown = toDisplayBodyAt(body, path, undefined, (displayUrl, original) => {
        const list = next.get(displayUrl);
        if (list === undefined) {
          next.set(displayUrl, [original]);
        } else if (!list.includes(original)) {
          list.push(original);
        }
      });
      if (next.size === 0) {
        originalsByPath.delete(path);
      } else {
        originalsByPath.set(path, next);
      }
      return shown;
    },

    toDisk(body, path = "") {
      const originals = originalsByPath.get(path);
      const used = new Map<string, number>();
      return toDiskBodyAt(
        body,
        (url) => {
          const task = records.get(url)?.task ?? null;
          return task?.status === "done" && task.rel !== null ? task.rel : undefined;
        },
        path,
        (url) => {
          const list = originals?.get(url);
          if (list === undefined || list.length === 0) {
            return undefined;
          }
          const index = used.get(url) ?? 0;
          used.set(url, index + 1);
          return list[Math.min(index, list.length - 1)];
        },
      );
    },

    blockedReason(body) {
      return blockedOf(body)?.message ?? null;
    },

    blockedFailure(body) {
      return blockedOf(body);
    },

    coverUrl(cover) {
      return mediaUrl(cover);
    },
  };
}
