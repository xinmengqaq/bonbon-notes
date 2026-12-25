import type { EditorDocumentBlock, EditorMode } from "md-blockkit";
import type { NoteCache } from "../../api/cache.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteRef } from "../../shared/types.ts";

export interface EditorStore {
  /** 这一目标正在编辑的正文；没改过时取指定路径副本里的正文。 */
  bodyOf(ref: NoteRef): string;
  setBody(ref: NoteRef, body: string): void;
  /** 当前会话是编辑还是阅读；只存内存，不持久化。 */
  mode(): EditorMode;
  setMode(mode: EditorMode): void;
  /** 这一目标有没有本地草稿：打开页签时据此决定要不要把磁盘正文换成显示格式。 */
  hasDraft(ref: NoteRef): boolean;
  /** 删除成功后丢掉指定路径的草稿；其他路径不动。 */
  forget(ref: NoteRef): void;
  /** 同一身份显式改名：把草稿移到新路径键，正文保留。 */
  rename(previous: NoteRef, next: NoteRef): void;
  /** 任一页签的未保存正文是否还引用这个地址；切换页签时预览地址不能提前回收。 */
  usesImage(url: string): boolean;
  /** 当前编辑器实例已提交文档的字数样本；由 EditorPane 用编辑器公开快照更新。 */
  wordCount(): WordCountSample | null;
  setWordCount(sample: WordCountSample): void;
  subscribe(listener: () => void): () => void;
}

/** 判断正文是否真的引用了某个图片地址；生产由根层注入 imageUrls 解析器，避免字符串误判。 */
export type ImageReferenceMatcher = (body: string, url: string) => boolean;

/**
 * 正在编辑的正文，每篇一份、按路径存。
 * 关闭页签不删草稿：autosave 还要用它把没保存的正文落盘。
 */
export function createEditorStore(
  cache: NoteCache,
  referencesImage: ImageReferenceMatcher = () => false,
): EditorStore {
  const drafts = new Map<string, string>();
  const listeners = new Set<() => void>();
  let mode: EditorMode = "edit";
  let wordCountSample: WordCountSample | null = null;

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    bodyOf(ref) {
      const draft = drafts.get(noteKey(ref));
      if (draft !== undefined) {
        return draft;
      }
      return cache.getTarget(ref)?.body ?? "";
    },

    setBody(ref, body) {
      const key = noteKey(ref);
      const current = drafts.get(key) ?? cache.getTarget(ref)?.body ?? "";
      if (current === body) {
        return;
      }
      drafts.set(key, body);
      notify();
    },

    mode() {
      return mode;
    },

    setMode(next) {
      if (next === mode) {
        return;
      }
      mode = next;
      notify();
    },

    forget(ref) {
      drafts.delete(noteKey(ref));
      notify();
    },

    hasDraft(ref) {
      return drafts.has(noteKey(ref));
    },

    rename(previous, next) {
      const oldKey = noteKey(previous);
      const newKey = noteKey(next);
      if (oldKey === newKey || !drafts.has(oldKey)) {
        return;
      }
      const body = drafts.get(oldKey)!;
      drafts.delete(oldKey);
      drafts.set(newKey, body);
      notify();
    },

    usesImage(url) {
      for (const body of drafts.values()) {
        if (referencesImage(body, url)) {
          return true;
        }
      }
      return false;
    },

    wordCount() {
      return wordCountSample;
    },

    setWordCount(sample) {
      if (
        wordCountSample !== null &&
        wordCountSample.noteId === sample.noteId &&
        wordCountSample.count === sample.count
      ) {
        return;
      }
      wordCountSample = sample;
      notify();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/**
 * 文档纯文本块树的字数：代码块、图片、分割线不计，其余块取 text；
 * details 的 text 已合并摘要与子块，不再遍历 children 重复计数。
 * 去掉所有空白后按 Unicode 码点计数，和界面显示的「字」一致。
 */
export function countBlocks(blocks: readonly EditorDocumentBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === "code" || block.type === "image" || block.type === "divider") {
      continue;
    }
    total += Array.from(block.text.replace(/\s+/g, "")).length;
  }
  return total;
}

export interface WordCountSample {
  noteId: string;
  count: number;
}

export type WordCountDirection = "none" | "up" | "down";

/**
 * 字数装饰动效的方向：首次载入、切换笔记、字数不变都不动；
 * 同一篇里字数增加向上、减少向下。只决定动效方向，不参与字数计算。
 */
export function wordCountDirection(
  previous: WordCountSample | null,
  next: WordCountSample,
): WordCountDirection {
  if (previous === null || previous.noteId !== next.noteId) {
    return "none";
  }
  if (next.count > previous.count) {
    return "up";
  }
  if (next.count < previous.count) {
    return "down";
  }
  return "none";
}

export interface NoteStamp {
  /** 今年的写「12.13」，往年的带年份；解析不了的日期不显示。 */
  day: string;
  /** 本地时间「14:20」。 */
  time: string;
}

/** 纸面头部的日期与时间；时间来自文件 mtime（Unix 毫秒），解析不了就留空。 */
export function formatStamp(mtime: number, now: Date = new Date()): NoteStamp {
  if (!Number.isFinite(mtime) || mtime <= 0) {
    return { day: "", time: "" };
  }
  const date = new Date(mtime);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1970) {
    return { day: "", time: "" };
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return {
    day:
      date.getFullYear() === now.getFullYear()
        ? `${month}.${day}`
        : `${date.getFullYear()}.${month}.${day}`,
    time: `${hours}:${minutes}`,
  };
}
