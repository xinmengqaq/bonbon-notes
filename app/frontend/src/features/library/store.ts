import type { CacheChange, NoteCache } from "../../api/cache.ts";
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
  /** 捕获目标时用的文件版本（Unix 毫秒）。 */
  mtime: number;
  /** 搜索用的小写字段：标题 / 标签（空格拼接）/ 正文；排序规则归搜索模块。 */
  searchTitle: string;
  searchTags: string;
  searchBody: string;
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
  /** 手动按最近更新重新排序；平时保存/自动保存不改变目录顺序。 */
  refreshOrder(): void;
  subscribe(listener: () => void): () => void;
}

const EXCERPT_CHARS = 80;
const MISSING_TITLE = "没有标题";

/** 新改的在前；时间缺失或坏掉的排最后。 */
function compareUpdated(a: Note, b: Note): number {
  const left = timeOf(a.updated);
  const right = timeOf(b.updated);
  if (left === right) {
    return 0;
  }
  return left < right ? 1 : -1;
}

/** 按更新时间倒序的路径序；时间相同保留传入顺序（刷新时保留当前顺序）。 */
function sortPaths(notes: Note[], currentIndex?: Map<string, number>): string[] {
  return notes
    .map((note, index) => ({ note, index }))
    .sort((a, b) => {
      const time = compareUpdated(a.note, b.note);
      if (time !== 0) {
        return time;
      }
      if (currentIndex !== undefined) {
        const left = currentIndex.get(a.note.path) ?? Number.MAX_SAFE_INTEGER;
        const right = currentIndex.get(b.note.path) ?? Number.MAX_SAFE_INTEGER;
        if (left !== right) {
          return left - right;
        }
      }
      return a.index - b.index;
    })
    .map(({ note }) => note.path);
}

/** 正文派生结果；只依赖正文，标题、标签、日期和顺序都不进缓存。 */
export interface BodyFields {
  excerpt: string;
  searchBody: string;
}

/** 按路径和当前正文计算一次派生；测试可注入计数实现，生产默认与旧逻辑一致。 */
export type BodyDeriver = (path: string, body: string) => BodyFields;

function defaultDeriver(_path: string, body: string): BodyFields {
  return { excerpt: excerptOf(body), searchBody: body.toLowerCase() };
}

/**
 * 目录状态。副本归 cache，这里只负责稳定顺序、算摘要、把载入结果翻成三种视图。
 * 首次载入按更新时间排；之后保存/自动保存只更新行内容不挪位置；
 * 新建/复制的新行放最前可见，删除移除，只有 refreshOrder 才整体按最近更新重排。
 * 测试传假的 cache 和固定时钟，不用碰 React。
 *
 * 正文派生按路径缓存并核对 body 是否变化：行重建时未改正文的笔记直接复用摘要与小写正文，
 * 但标题、标签、日期等其它字段每次都按当前值重算，不能因缓存正文冻结相对时间或标签。
 * 失效契约：整库 load 清空全部；remove 删除该路径；move 删除旧路径键（同正文可迁移到新键，
 * 仍按 body 核对）；upsert 由 body 比较决定是否重算。旧路径键必须清掉，否则同名复用时复用错正文。
 */
export function createLibraryStore(
  cache: NoteCache,
  now: () => Date = () => new Date(),
  deriveBody: BodyDeriver = defaultDeriver,
): LibraryStore {
  let view: LibraryView = { status: "loading" };
  let order: string[] = [];
  let initialized = false;
  const listeners = new Set<() => void>();
  const bodyCache = new Map<string, BodyFields & { body: string }>();

  function bodyOf(note: Note): BodyFields {
    const cached = bodyCache.get(note.path);
    if (cached !== undefined && cached.body === note.body) {
      return cached;
    }
    const fields = deriveBody(note.path, note.body);
    bodyCache.set(note.path, { body: note.body, ...fields });
    return fields;
  }

  function rowsOf(byPath: Map<string, Note>): NoteRow[] {
    return order.map((path) => {
      const note = byPath.get(path)!;
      return rowOfWithBody(note, now(), bodyOf(note));
    });
  }

  function applyCacheChange(change?: CacheChange): void {
    if (change === undefined) {
      return;
    }
    if (change.kind === "load") {
      bodyCache.clear();
      return;
    }
    if (change.kind === "remove") {
      bodyCache.delete(change.path);
      return;
    }
    if (change.kind === "move" && change.previousPath !== change.path) {
      const moved = bodyCache.get(change.previousPath);
      bodyCache.delete(change.previousPath);
      if (moved !== undefined && !bodyCache.has(change.path)) {
        bodyCache.set(change.path, moved);
      }
    }
  }

  function set(next: LibraryView): void {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function syncFromCache(change?: CacheChange): void {
    applyCacheChange(change);
    const notes = cache.all();
    const byPath = new Map(notes.map((note) => [note.path, note] as const));
    if (!initialized) {
      order = sortPaths(notes);
      initialized = true;
    } else {
      // 只有显式旧路径→新路径才保留原行位置；同 id 的其它路径绝不凭 id 配对。
      const rename =
        change?.kind === "move" && change.previousPath !== change.path
          ? { from: change.previousPath, to: change.path }
          : null;
      const kept: string[] = [];
      const used = new Set<string>();
      for (const path of order) {
        if (byPath.has(path)) {
          kept.push(path);
          used.add(path);
          continue;
        }
        if (
          rename !== null &&
          path === rename.from &&
          byPath.has(rename.to) &&
          !used.has(rename.to)
        ) {
          kept.push(rename.to);
          used.add(rename.to);
        }
      }
      // 新建/复制/外部新增或无法证明是改名的路径：放最前，彼此按更新时间倒序。
      const fresh = notes
        .filter((note) => !used.has(note.path))
        .sort(compareUpdated)
        .map((note) => note.path);
      order = [...fresh, ...kept];
    }
    set({ status: "ready", rows: rowsOf(byPath) });
  }

  cache.subscribe((change) => syncFromCache(change));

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

    refreshOrder() {
      if (view.status !== "ready") {
        return;
      }
      const notes = cache.all();
      const byPath = new Map(notes.map((note) => [note.path, note] as const));
      const currentIndex = new Map(order.map((path, index) => [path, index] as const));
      order = sortPaths(notes, currentIndex);
      set({ status: "ready", rows: rowsOf(byPath) });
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
  return [...notes].sort(compareUpdated).map((note) => rowOf(note, now));
}

function rowOf(note: Note, now: Date): NoteRow {
  return rowOfWithBody(note, now, defaultDeriver(note.path, note.body));
}

function rowOfWithBody(note: Note, now: Date, body: BodyFields): NoteRow {
  const title = note.title.trim() === "" ? MISSING_TITLE : note.title.trim();
  return {
    id: note.id,
    path: note.path,
    title,
    day: formatDay(note.updated, now),
    updated: note.updated,
    excerpt: body.excerpt,
    tags: note.tags,
    ...(note.cover === undefined || note.cover === "" ? {} : { cover: note.cover }),
    mtime: note.mtime,
    searchTitle: title.toLowerCase(),
    searchTags: note.tags.join(" ").toLowerCase(),
    searchBody: body.searchBody,
  };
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
