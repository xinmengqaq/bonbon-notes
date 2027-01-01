import type { CacheChange, NoteCache } from "../../api/cache.ts";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { ListFoldersData, CachedNote, Note } from "../../shared/types.ts";
import { collectFolderPaths, expandAncestors, parentDirOf } from "./tree.ts";

/** 目录里一行要显示的东西；摘要、日期、搜索文本都是算出来的，不落盘。 */
export interface NoteRow {
  path: string;
  title: string;
  day: string;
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

/** 一次定位请求：展开祖先并滚动到对应笔记行；seq 递增保证同一路径重复定位也会触发滚动。 */
export interface LibraryReveal {
  path: string;
  seq: number;
}

/** 目录树在会话里的界面状态：折叠集合、最近一次定位请求与可信目录枚举的文件夹。 */
export interface LibraryTreeState {
  collapsed: ReadonlySet<string>;
  reveal: LibraryReveal | null;
  /** 可信目录枚举的文件夹（含空文件夹），与笔记路径派生的目录合并进同一棵树。 */
  folders: readonly string[];
}

/** 取可信目录枚举；api/index.ts 传 api.listFolders，测试传假的。 */
export type ListLibraryFolders = () => Promise<Outcome<ListFoldersData>>;

export interface LibraryStore {
  get(): LibraryView;
  /** 目录树的会话状态快照；只在折叠集合、定位请求或文件夹列表变化时换新对象。 */
  treeState(): LibraryTreeState;
  load(): Promise<void>;
  /** 重新取可信目录枚举；成功后更新文件夹，失败时按目录加载失败处理。 */
  refreshFolders(): Promise<Outcome<void>>;
  /** 手动按最近更新重新排序；平时保存/自动保存不改变目录顺序。 */
  refreshOrder(): void;
  /** 展开或折叠一个文件夹；只影响树的可见行，不改平铺顺序。 */
  toggle(path: string): void;
  /** 折叠树里的全部文件夹。 */
  collapseAll(): void;
  /** 展开树里的全部文件夹。 */
  expandAll(): void;
  /** 文件夹删除成功后立即从会话树里移除这些目录及其子目录与折叠状态，避免留下已删路径。 */
  forgetFolders(paths: readonly string[]): void;
  /** 展开目标笔记的祖先文件夹，并请求滚动到它所在的行。 */
  reveal(path: string): void;
  subscribe(listener: () => void): () => void;
}

const EXCERPT_CHARS = 80;
const MISSING_TITLE = "没有标题";

/** 新改的在前；时间缺失或坏掉的排最后。 */
function compareUpdated(a: CachedNote, b: CachedNote): number {
  const left = timeOf(a.mtime);
  const right = timeOf(b.mtime);
  if (left === right) {
    return 0;
  }
  return left < right ? 1 : -1;
}

/** 按更新时间倒序的路径序；时间相同保留传入顺序（刷新时保留当前顺序）。 */
function sortPaths(notes: CachedNote[], currentIndex?: Map<string, number>): string[] {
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

function sameFolderList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((path, index) => path === b[index]);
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
  listFolders?: ListLibraryFolders,
): LibraryStore {
  let view: LibraryView = { status: "loading" };
  let order: string[] = [];
  let initialized = false;
  const listeners = new Set<() => void>();
  const bodyCache = new Map<string, BodyFields & { body: string; preview?: true }>();
  // 展开状态只记折叠的路径：新出现的目录默认展开，首次载入自然全部展开；换库随新 store 清空。
  let collapsed = new Set<string>();
  let reveal: LibraryReveal | null = null;
  let revealSeq = 0;
  let folders: readonly string[] = [];
  let folderRequestSeq = 0;
  let folderAppliedSeq = 0;
  let treeSnapshot: LibraryTreeState = { collapsed, reveal, folders };

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  async function requestFolders(): Promise<Outcome<readonly string[]> | null> {
    if (listFolders === undefined) {
      return null;
    }
    try {
      const outcome = await listFolders();
      if (!outcome.ok) {
        return { ok: false, code: outcome.code, message: outcome.message };
      }
      const dirs = outcome.data?.dirs;
      if (!Array.isArray(dirs)) {
        return { ok: false, code: 0, message: messageOf(undefined) };
      }
      return { ok: true, data: [...dirs] };
    } catch {
      return { ok: false, code: 0, message: messageOf(undefined) };
    }
  }
  function bodyOf(note: CachedNote): BodyFields {
    if (note.body === undefined) {
      const cached = bodyCache.get(note.path);
      if (cached?.preview && cached.body === note.preview) return cached;
      const fields = {preview:true as const,body:note.preview, excerpt:excerptOf(note.preview), searchBody:""};
      bodyCache.set(note.path,fields);
      return fields;
    }
    const cached = bodyCache.get(note.path);
    if (cached !== undefined && !cached.preview && cached.body === note.body) {
      return cached;
    }
    const fields = deriveBody(note.path, note.body);
    bodyCache.set(note.path, { body: note.body, ...fields });
    return fields;
  }
  /** 上一轮生成的行对象：字段完全相同的行重建时复用旧对象，未改动的行引用保持不变。 */
  let rowsByPath = new Map<string, NoteRow>();
  function rowsOf(byPath: Map<string, CachedNote>): NoteRow[] {
    const next = new Map<string, NoteRow>();
    const rows = order.map((path) => {
      const note = byPath.get(path)!;
      const built = rowOfWithBody(note, now(), bodyOf(note));
      const previous = rowsByPath.get(path);
      const row = previous !== undefined && sameRow(previous, built) ? previous : built;
      next.set(path, row);
      return row;
    });
    rowsByPath = next;
    return rows;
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
    notify();
  }

  function publishTree(nextCollapsed: Set<string>, nextReveal: LibraryReveal | null): void {
    collapsed = nextCollapsed;
    reveal = nextReveal;
    treeSnapshot = { collapsed, reveal, folders };
    notify();
  }

  function publishFolders(next: readonly string[]): void {
    if (sameFolderList(folders, next)) {
      return;
    }
    folders = [...next];
    treeSnapshot = { collapsed, reveal, folders };
    notify();
  }

  function folderPaths(): string[] {
    return view.status === "ready"
      ? collectFolderPaths(
          view.rows.map((row) => row.path),
          folders,
        )
      : [];
  }

  function syncFromCache(change?: CacheChange): void {
    applyCacheChange(change);
    const notes = cache.all();
    const byPath = new Map(notes.map((note) => [note.path, note] as const));
    if (!initialized) {
      order = sortPaths(notes);
      initialized = true;
    } else {
      // 只有同一目录内的显式旧路径→新路径才保留原行位置；跨目录移动按新增放到目标目录笔记区最前。
      // 改名只按显式旧路径迁移，不跨路径配对。
      const moveSameDir =
        change?.kind === "move" &&
        change.previousPath !== change.path &&
        parentDirOf(change.previousPath) === parentDirOf(change.path)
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
          moveSameDir !== null &&
          path === moveSameDir.from &&
          byPath.has(moveSameDir.to) &&
          !used.has(moveSameDir.to)
        ) {
          kept.push(moveSameDir.to);
          used.add(moveSameDir.to);
        }
      }
      // 新建/复制/外部新增、跨目录移动或无法证明是改名的路径：放最前，彼此按更新时间倒序。
      const fresh = notes
        .filter((note) => !used.has(note.path))
        .sort(compareUpdated)
        .map((note) => note.path);
      order = [...fresh, ...kept];
    }
    const rows = rowsOf(byPath);
    if (view.status === "ready" && sameRowList(view.rows, rows)) {
      // 每一行的显示内容都与上一版相同（例如保存成功后撤掉与确认副本一致的乐观正文）：不发通知。
      return;
    }
    set({ status: "ready", rows });
  }

  cache.subscribe((change) => syncFromCache(change));

  return {
    get() {
      return view;
    },

    treeState() {
      return treeSnapshot;
    },

    async load() {
      set({ status: "loading" });
      const folderSeq = (folderRequestSeq += 1);
      const [outcome, folderOutcome] = await Promise.all([cache.load(), requestFolders()]);
      let folderFailure: string | null = null;
      if (folderOutcome !== null) {
        if (folderSeq < folderAppliedSeq) {
          // 更新的文件夹请求已先落地；本次旧快照不能倒回去覆盖它。
        } else {
          folderAppliedSeq = folderSeq;
          if (folderOutcome.ok) {
            publishFolders(folderOutcome.data);
          } else {
            folderFailure = folderOutcome.message;
          }
        }
      }
      if (!outcome.ok) {
        set({ status: "failed", message: outcome.message });
      } else if (folderFailure !== null) {
        set({ status: "failed", message: folderFailure });
      }
    },

    async refreshFolders() {
      if (listFolders === undefined) {
        return { ok: true, data: undefined };
      }
      const folderSeq = (folderRequestSeq += 1);
      const outcome = await requestFolders();
      if (outcome === null) {
        return { ok: true, data: undefined };
      }
      if (folderSeq < folderAppliedSeq) {
        // 更新的请求已经应用；旧结果不回写，状态以最新一次为准。
        return { ok: true, data: undefined };
      }
      folderAppliedSeq = folderSeq;
      if (!outcome.ok) {
        // 目录加载失败沿用现有失败视图与重试，不继续展示可能过期的树。
        set({ status: "failed", message: outcome.message });
        return { ok: false, code: outcome.code, message: outcome.message };
      }
      publishFolders(outcome.data);
      return { ok: true, data: undefined };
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

    toggle(path) {
      if (path === "" || view.status !== "ready") {
        return;
      }
      const next = new Set(collapsed);
      if (next.has(path)) {
        next.delete(path);
      } else {
        next.add(path);
      }
      publishTree(next, reveal);
    },

    collapseAll() {
      if (view.status !== "ready") {
        return;
      }
      const all = new Set(folderPaths());
      if (all.size === collapsed.size && [...all].every((path) => collapsed.has(path))) {
        return;
      }
      publishTree(all, reveal);
    },

    expandAll() {
      if (collapsed.size === 0) {
        return;
      }
      publishTree(new Set(), reveal);
    },

    forgetFolders(paths) {
      const removed = paths.filter((path) => path !== "");
      if (removed.length === 0) {
        return;
      }
      const within = (path: string): boolean =>
        removed.some((folder) => path === folder || path.startsWith(`${folder}/`));
      const nextFolders = folders.filter((path) => !within(path));
      const nextCollapsed = [...collapsed].some(within)
        ? new Set([...collapsed].filter((path) => !within(path)))
        : collapsed;
      if (nextFolders.length === folders.length && nextCollapsed === collapsed) {
        return;
      }
      folders = nextFolders;
      collapsed = nextCollapsed;
      treeSnapshot = { collapsed, reveal, folders };
      notify();
    },

    reveal(path) {
      if (path === "") {
        return;
      }
      revealSeq += 1;
      publishTree(expandAncestors(collapsed, path), { path, seq: revealSeq });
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

function rowOfWithBody(note: CachedNote, now: Date, body: BodyFields): NoteRow {
  const title = note.title.trim() === "" ? MISSING_TITLE : note.title.trim();
  return {
    path: note.path,
    title,
    day: formatDay(note.mtime, now),
    excerpt: body.excerpt,
    tags: note.tags,
    ...(note.cover === undefined || note.cover === "" ? {} : { cover: note.cover }),
    mtime: note.mtime,
    searchTitle: title.toLowerCase(),
    searchTags: note.tags.join(" ").toLowerCase(),
    searchBody: body.searchBody,
  };
}

function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((tag, index) => tag === b[index]));
}

/** 行的全部展示与搜索字段是否都与旧行一致；path 相同前提下任一字段变了都要换新行。 */
function sameRow(a: NoteRow, b: NoteRow): boolean {
  return (
    a.path === b.path &&
    a.title === b.title &&
    a.day === b.day &&
    a.excerpt === b.excerpt &&
    a.mtime === b.mtime &&
    a.cover === b.cover &&
    a.searchTitle === b.searchTitle &&
    a.searchTags === b.searchTags &&
    a.searchBody === b.searchBody &&
    sameTags(a.tags, b.tags)
  );
}

function sameRowList(a: readonly NoteRow[], b: readonly NoteRow[]): boolean {
  return a.length === b.length && a.every((row, index) => row === b[index]);
}

function timeOf(mtime: number): number {
  return Number.isFinite(mtime) && mtime > 0 ? mtime : Number.NEGATIVE_INFINITY;
}

/** 今年的写「12.12」，往年的带年份；解析不了的日期不显示。 */
export function formatDay(mtime: number, now: Date): string {
  if (!Number.isFinite(mtime) || mtime <= 0) {
    return "";
  }
  const date = new Date(mtime);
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
  const chars: string[] = [];
  for (const ch of text) { chars.push(ch); if (chars.length > EXCERPT_CHARS) break; }
  if (chars.length <= EXCERPT_CHARS) {
    return text;
  }
  return chars.slice(0, EXCERPT_CHARS).join("").trimEnd();
}
