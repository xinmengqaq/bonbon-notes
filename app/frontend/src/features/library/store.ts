import type { NoteCache } from "../../api/cache.ts";
import type { Note } from "../../shared/types.ts";

/** 目录里一行要显示的东西；摘要、日期、搜索文本都是算出来的，不落盘。 */
export interface NoteRow {
  id: string;
  path: string;
  title: string;
  day: string;
  updated: string;
  excerpt: string;
  tags: string[];
  /** 封面相对路径；没有封面时省略。 */
  cover?: string;
  /** 标题 + 标签 + 正文，统一小写；搜索模块只对这个串做包含判断。 */
  searchText: string;
}

export type LibraryView =
  | { status: "loading" }
  | { status: "ready"; rows: NoteRow[] }
  | { status: "failed"; message: string };

/** 原生右键菜单要交回页面的动作；在文件夹中显示由后端直接做，空串表示没选。 */
export type NoteMenuAction = "edit" | "duplicate" | "delete";

/** 只认三个已知动作；空串和以后新增的 Go 动作都不会误触发页面行为。 */
export function noteMenuAction(data: unknown): NoteMenuAction | null {
  return data === "edit" || data === "duplicate" || data === "delete" ? data : null;
}

export interface LibraryStore {
  get(): LibraryView;
  load(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

const EXCERPT_CHARS = 80;
const MISSING_TITLE = "没有标题";

/**
 * 目录状态。副本归 cache，这里只负责排序、算摘要、把载入结果翻成三种视图。
 * 测试传假的 cache 和固定时钟，不用碰 React。
 */
export function createLibraryStore(cache: NoteCache, now: () => Date = () => new Date()): LibraryStore {
  let view: LibraryView = { status: "loading" };
  const listeners = new Set<() => void>();

  function set(next: LibraryView): void {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  }

  cache.subscribe(() => {
    // 副本换了就按最新一份重画：初次载入、重试成功、以后的外部改动都走这里。
    set({ status: "ready", rows: buildRows(cache.all(), now()) });
  });

  return {
    get() {
      return view;
    },

    async load() {
      set({ status: "loading" });
      const outcome = await cache.load();
      if (!outcome.ok) {
        set({ status: "failed", message: outcome.message });
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 新改的在前；时间缺失或坏掉的排最后。 */
export function buildRows(notes: Note[], now: Date): NoteRow[] {
  return [...notes]
    .sort((a, b) => {
      const left = timeOf(a.updated);
      const right = timeOf(b.updated);
      if (left === right) {
        return 0;
      }
      return left < right ? 1 : -1;
    })
    .map((note) => {
      const title = note.title.trim() === "" ? MISSING_TITLE : note.title.trim();
      return {
        id: note.id,
        path: note.path,
        title,
        day: formatDay(note.updated, now),
        updated: note.updated,
        excerpt: excerptOf(note.body),
        tags: note.tags,
        ...(note.cover === undefined || note.cover === "" ? {} : { cover: note.cover }),
        searchText: `${title}\n${note.tags.join(" ")}\n${note.body}`.toLowerCase(),
      };
    });
}

function timeOf(iso: string): number {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** 今年的写「12.12」，往年的带年份；解析不了的日期不显示。 */
export function formatDay(iso: string, now: Date): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime()) || date.getFullYear() < 1970) {
    return "";
  }
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  if (date.getFullYear() === now.getFullYear()) {
    return `${month}.${day}`;
  }
  return `${date.getFullYear()}.${month}.${day}`;
}

/** 把 Markdown 压成一行纯文本，给目录行当摘要；不改正文。 */
export function excerptOf(body: string): string {
  const text = body
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/~~~[\s\S]*?~~~/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s{0,3}>\s?/gm, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "")
    .replace(/^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$/gm, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[`*_~]/g, "")
    .replace(/\|/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const chars = Array.from(text);
  if (chars.length <= EXCERPT_CHARS) {
    return text;
  }
  return chars.slice(0, EXCERPT_CHARS).join("").trimEnd();
}
