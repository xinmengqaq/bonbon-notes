import type { EditorMode } from "md-blockkit";
import type { NoteCache } from "../../api/cache.ts";

export interface EditorStore {
  /** 这一篇正在编辑的正文；没改过时取副本里的正文。 */
  bodyOf(id: string): string;
  setBody(id: string, body: string): void;
  /** 当前会话是编辑还是阅读；只存内存，不持久化。 */
  mode(): EditorMode;
  setMode(mode: EditorMode): void;
  /** 这一篇有没有本地草稿：打开页签时据此决定要不要把磁盘正文换成显示格式。 */
  hasDraft(id: string): boolean;
  /** 删除成功后丢掉这篇的草稿；留着的话下次打开会拿删除前的正文。 */
  forget(id: string): void;
  /** 任一页签的未保存正文是否还引用这个地址；切换页签时预览地址不能提前回收。 */
  usesImage(url: string): boolean;
  subscribe(listener: () => void): () => void;
}

/**
 * 正在编辑的正文，每篇一份、按 id 存。
 * 关闭页签不删草稿：autosave 还要用它把没保存的正文落盘。
 */
export function createEditorStore(cache: NoteCache): EditorStore {
  const drafts = new Map<string, string>();
  const listeners = new Set<() => void>();
  let mode: EditorMode = "edit";

  const notify = (): void => {
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    bodyOf(id) {
      const draft = drafts.get(id);
      if (draft !== undefined) {
        return draft;
      }
      return cache.getById(id)?.body ?? "";
    },

    setBody(id, body) {
      const current = drafts.get(id) ?? cache.getById(id)?.body ?? "";
      if (current === body) {
        return;
      }
      drafts.set(id, body);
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

    forget(id) {
      drafts.delete(id);
      notify();
    },

    hasDraft(id) {
      return drafts.has(id);
    },

    usesImage(url) {
      for (const body of drafts.values()) {
        if (body.includes(url)) {
          return true;
        }
      }
      return false;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 页签上的字数：去掉 Markdown 记号和空白后的字符数。 */
export function countChars(body: string): number {
  const text = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_~`|]/g, "")
    .replace(/\s+/g, "");
  return Array.from(text).length;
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

/** 纸面头部的日期与时间；时间来自 Note.updated，解析不了就留空。 */
export function formatStamp(iso: string, now: Date = new Date()): NoteStamp {
  const date = new Date(iso);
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
