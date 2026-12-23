import type { CachedNote, CatalogEntry } from "../shared/types.ts";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteOf } from "../shared/note.ts";
import type { Note, NoteRef, TagCandidate } from "../shared/types.ts";

/** 目录快照允许只含元数据，完整笔记由 ensure 按需补齐。 */
type CatalogData = {gen: number; notes: CachedNote[]};
export type ListNotes = () => Promise<Outcome<CatalogData>>;

/** 副本变化通知给目录等订阅者；move 带显式旧路径，目录据此保留改名行位置而不按 id 猜。 */
export type CacheChange =
  | { kind: "load" }
  | { kind: "upsert"; path: string }
  | { kind: "move"; previousPath: string; path: string }
  | { kind: "remove"; path: string };

export interface NoteCache<T extends CachedNote = CachedNote> {
  /** 重新读整库；并发调用共用同一次请求；代际不匹配或形状不对时丢弃且不覆盖副本。 */
  load(refresh?: NoteRef): Promise<Outcome<void>>;
  ensure?(ref: NoteRef): Promise<Outcome<Note>>;
  retain?(path: string): () => void;
  trim?(protectedNote: (note: Note) => boolean, release?: (note: Note) => void): void;
  all(): T[];
  /** 按相对库根的路径取一篇（含仅供显示的乐观正文）。 */
  get(path: string): T | undefined;
  /** 按 (path, id) 取一篇：同 id 多份时只认指定路径，不按 id 回退。 */
  getTarget(ref: NoteRef): T | undefined;
  /** 已确认的磁盘侧笔记：不含仅供显示的乐观正文；保存基线和响应核对只认它。 */
  confirmed(ref: NoteRef): T | undefined;
  /** 按路径插入或更新已确认副本；同 id 的其他路径不动。 */
  add(note: Note): void;
  /** 只更新已存在的同路径已确认副本；路径不在时不按 id 猜，也不插入。 */
  replace(note: Note): void;
  /** 显式旧路径 → 新路径改名；只移除该旧路径上同一身份的那篇，再登记新路径。 */
  rename(previousPath: string, note: Note): void;
  /** 外部遍历/删除：只在指定路径上确实是这篇 id 时拿掉；返回是否真的删了。 */
  remove(path: string, id: string): boolean;
  /** 只改显示层的乐观正文；已确认副本与版本不动，返回令牌供本次结果结算。 */
  setOptimistic(path: string, id: string, body: string): number | null;
  /** 只撤掉该令牌对应的乐观正文；被后来乐观副本取代时不动。 */
  clearOptimistic(token: number): void;
  /** 整库标签候选（按篇去重计数、按首次出现顺序）；表单与 S4 共用，不随搜索/筛选缩窄。 */
  tagCandidates(): TagCandidate[];
  subscribe(listener: (change: CacheChange) => void): () => void;
}

/**
 * 从任意一份笔记集合派生全库标签候选：trim、跳过空白、同篇重复只算一次；
 * 返回按首次出现排序的原始计数，排序与固定在 S4。
 */
export function collectTagCandidates(notes: { tags: string[] }[]): TagCandidate[] {
  const counts = new Map<string, number>();
  for (const note of notes) {
    const seen = new Set<string>();
    for (const raw of note.tags) {
      const tag = raw.trim();
      if (tag === "" || seen.has(tag)) {
        continue;
      }
      seen.add(tag);
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([tag, count]) => ({ tag, count }));
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

function staleListFailure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

function listNotesOf(data: unknown): CatalogData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = data as Partial<CatalogData>;
  if (typeof raw.gen !== "number" || !Number.isFinite(raw.gen) || !Array.isArray(raw.notes)) {
    return null;
  }
  const notes: CachedNote[] = [];
  for (const item of raw.notes) {
    if (item && typeof item === "object" && !("body" in item) && "preview" in item &&
        typeof item.preview === "string" && noteOf({ ...item, body: item.preview })) {
      notes.push(item as CatalogEntry);
      continue;
    }
    const note = noteOf(item);
    if (note === null) {
      return null;
    }
    notes.push(note);
  }
  return { gen: raw.gen, notes };
}

type CacheMutation =
  | { kind: "add"; note: Note }
  | { kind: "replace"; note: Note }
  | { kind: "rename"; previousPath: string; note: Note }
  | { kind: "remove"; path: string; id: string };

interface PendingLoad {
  gen: number;
  promise: Promise<Outcome<void>>;
  changes: CacheMutation[];
}

function applyMutation(target: Map<string, CachedNote>, mutation: CacheMutation): void {
  if (mutation.kind === "add") {
    target.set(mutation.note.path, mutation.note);
    return;
  }
  if (mutation.kind === "replace") {
    // 加载期间的 replace 已作用在当时的副本上；重放时不能因旧快照缺这一路径而被吞掉。
    target.set(mutation.note.path, mutation.note);
    return;
  }
  if (mutation.kind === "rename") {
    if (mutation.previousPath !== mutation.note.path) {
      const previous = target.get(mutation.previousPath);
      if (previous !== undefined && previous.id === mutation.note.id) {
        target.delete(mutation.previousPath);
      }
    }
    target.set(mutation.note.path, mutation.note);
    return;
  }
  const current = target.get(mutation.path);
  if (current !== undefined && current.id === mutation.id) {
    target.delete(mutation.path);
  }
}

/**
 * 笔记副本的唯一持有者，按 path 建索引；同 id 多份按路径各留一份。
 * 载入失败或响应的库代际不是当前会话时保留上一份副本并原样返回失败，不覆盖。
 * 载入期间的本地/事件变更按顺序记下，快照落地后重放，避免旧 List 吞掉同代际实时变化。
 */
export function createCache(listNotes: ListNotes, currentGen: () => number, read: (row: CatalogEntry) => Promise<Outcome<Note>>): NoteCache & Required<Pick<NoteCache,"ensure"|"trim">>;
export function createCache(listNotes: () => Promise<Outcome<{gen:number; notes:Note[]}>>, currentGen: () => number): NoteCache<Note>;
export function createCache(listNotes: ListNotes, currentGen: () => number, read?: (row: CatalogEntry) => Promise<Outcome<Note>>): NoteCache {
  /** 已确认副本（磁盘侧可信内容）。 */
  let byPath = new Map<string, CachedNote>();
  /** 仅供显示的乐观正文：SaveBody 请求发出后界面先看到，结算时只撤这一份。 */
  const optimistic = new Map<string, { token: number; id: string; body: string }>();
  let tokenSeq = 0;
  let pending: PendingLoad | null = null;
  const listeners = new Set<(change: CacheChange) => void>();
  /** 全库标签候选缓存；只有标签或笔记集合可能变化时才失效，乐观正文不影响标签。 */
  let tagCandidatesCache: TagCandidate[] | null = null;

  function invalidateTagCandidates(): void {
    tagCandidatesCache = null;
  }

  function notify(change: CacheChange): void {
    for (const listener of listeners) {
      listener(change);
    }
  }

  function record(mutation: CacheMutation): void {
    if (pending !== null && pending.gen === currentGen()) {
      pending.changes.push(mutation);
    }
  }

  function displayOf(path: string): CachedNote | undefined {
    const base = byPath.get(path);
    if (base === undefined) {
      return undefined;
    }
    const over = optimistic.get(path);
    return over !== undefined && over.id === base.id ? { ...base, body: over.body } : base;
  }

  const retained = new Map<string,number>();
  const reads = new WeakMap<CatalogEntry, Promise<Outcome<Note>>>();
  const recent = new Map<string, Note>();
  function remember(note: Note) {
    recent.delete(note.path);
    recent.set(note.path, note);
  }
  return {
    retain(path) {
      retained.set(path,(retained.get(path) ?? 0)+1);
      return () => {
        const remaining = (retained.get(path) ?? 1)-1;
        if (remaining) retained.set(path,remaining);
        else retained.delete(path);
      };
    },
    ensure(ref) {
      const entry = byPath.get(ref.path);
      if (!entry || entry.id !== ref.id) return Promise.resolve(staleListFailure());
      if (entry.body !== undefined) {
        remember(entry);
        return Promise.resolve({ok: true, data: entry});
      }
      if (!read) return Promise.resolve(staleListFailure());
      const shared = reads.get(entry);
      if (shared) return shared;
      const gen = currentGen();
      const request = read(entry).then((result): Outcome<Note> => {
        if (!result.ok) return result;
        const note = noteOf(result.data);
        if (!note || gen !== currentGen() || byPath.get(entry.path) !== entry ||
            note.id !== entry.id || note.path !== entry.path || note.mtime !== entry.mtime) {
          return staleListFailure();
        }
        byPath.set(note.path, note);
        remember(note);
        notify({kind: "upsert", path: note.path});
        return {ok: true, data: note};
      }).finally(() => reads.delete(entry));
      reads.set(entry, request);
      return request;
    },
    trim(protectedNote, release) {
      if (!read || recent.size === 0) return;
      let bytes = 0, count = 0;
      const entries = [...recent].reverse();
      if (entries.length <= 20 && entries.reduce((size,[,n]) => size+n.body.length*2,0) <= 16*1024*1024) return;
      for (const [path,note] of entries) {
        if (byPath.get(path) !== note) { recent.delete(path); continue; }
        if (retained.has(path) || optimistic.has(path) || protectedNote(note)) continue;
        const size = note.body.length * 2;
        if (count < 20 && bytes + size <= 16 * 1024 * 1024) {
          bytes += size; count++; continue;
        }
        const {body, ...meta} = note;
        const preview = new TextDecoder().decode(new TextEncoder().encode(body.slice(0,512)));
        release?.(note);
        byPath.set(path, {...meta, preview});
        recent.delete(path);
        notify({kind: "upsert", path});
      }
    },
    load(refresh) {
      const requestGen = currentGen();
      if (pending !== null && pending.gen === requestGen) {
        return pending.promise;
      }
      const job: PendingLoad = {
        gen: requestGen,
        promise: Promise.resolve({ ok: true, data: undefined }),
        changes: [],
      };
      const promise = listNotes().then(async (outcome): Promise<Outcome<void>> => {
        if (!outcome.ok) {
          return { ok: false, code: outcome.code, message: outcome.message };
        }
        const data = listNotesOf(outcome.data);
        if (data === null || data.gen !== currentGen()) {
          // 旧会话的迟到 List 或形状不对的响应都不能覆盖当前副本。
          return staleListFailure<void>();
        }
        const next = new Map<string, CachedNote>();
        for (const note of data.notes) {
          next.set(note.path, note);
        }

        // 复核已驻留正文，不能用前缀或时间戳猜测全文相同。
        if (read) {
          for (const [path, old] of [...recent]) {
            const entry = next.get(path);
            if (!entry || entry.body !== undefined || old.id !== entry.id || path === refresh?.path) continue;
            const result = await read(entry);
            if (pending !== job || currentGen() !== requestGen) return staleListFailure();
            if (!result.ok) return result;
            const checked = noteOf(result.data);
            if (!checked || checked.path !== path || checked.id !== entry.id || checked.mtime !== entry.mtime) {
              return staleListFailure();
            }
            next.set(path, checked);
          }
        }
        for (const mutation of job.changes) applyMutation(next, mutation);
        recent.clear();
        for (const n of next.values()) if (n.body !== undefined) remember(n);
        byPath = next;
        // 整库快照是新的可信确认状态：旧请求留下的乐观显示不能盖在它上面。
        optimistic.clear();
        invalidateTagCandidates();
        notify({ kind: "load" });
        return { ok: true, data: undefined };
      }).finally(() => { if (pending === job) pending = null; });
      job.promise = promise;
      pending = job;
      return promise;
    },

    all() {
      return [...byPath.keys()].map((path) => displayOf(path)!);
    },

    get(path) {
      return displayOf(path);
    },

    getTarget(ref) {
      const note = byPath.get(ref.path);
      return note !== undefined && note.id === ref.id ? displayOf(ref.path) : undefined;
    },

    confirmed(ref) {
      const note = byPath.get(ref.path);
      return note !== undefined && note.id === ref.id ? note : undefined;
    },

    add(note) {
      const previous = byPath.get(note.path);
      if (previous === undefined || !sameTags(previous.tags, note.tags)) {
        invalidateTagCandidates();
      }
      byPath.set(note.path, note);
      remember(note);
      const over = optimistic.get(note.path);
      if (over !== undefined && over.id !== note.id) {
        optimistic.delete(note.path);
      }
      record({ kind: "add", note });
      notify({ kind: "upsert", path: note.path });
    },

    replace(note) {
      const previous = byPath.get(note.path);
      if (previous === undefined) {
        return;
      }
      if (!sameTags(previous.tags, note.tags)) {
        invalidateTagCandidates();
      }
      byPath.set(note.path, note);
      remember(note);
      const over = optimistic.get(note.path);
      if (over !== undefined && over.id !== note.id) {
        optimistic.delete(note.path);
      }
      record({ kind: "replace", note });
      notify({ kind: "upsert", path: note.path });
    },

    rename(previousPath, note) {
      recent.delete(previousPath);
      if (previousPath === note.path) {
        const previous = byPath.get(note.path);
        if (previous === undefined || !sameTags(previous.tags, note.tags)) {
          invalidateTagCandidates();
        }
        byPath.set(note.path, note);
        remember(note);
        const over = optimistic.get(note.path);
        if (over !== undefined && over.id !== note.id) {
          optimistic.delete(note.path);
        }
        record({ kind: "rename", previousPath, note });
        notify({ kind: "upsert", path: note.path });
        return;
      }
      // 路径集合变了，笔记遍历顺序可能随之改变，标签首次出现顺序也要重算。
      invalidateTagCandidates();
      const existing = byPath.get(previousPath);
      if (existing !== undefined && existing.id === note.id) {
        byPath.delete(previousPath);
        const over = optimistic.get(previousPath);
        if (over !== undefined && over.id === note.id) {
          optimistic.delete(previousPath);
          optimistic.set(note.path, over);
        }
      }
      const replacing = optimistic.get(note.path);
      if (replacing !== undefined && replacing.id !== note.id) {
        optimistic.delete(note.path);
      }
      byPath.set(note.path, note);
      remember(note);
      record({ kind: "rename", previousPath, note });
      notify({ kind: "move", previousPath, path: note.path });
    },

    remove(path, id) {
      const current = byPath.get(path);
      if (current === undefined || current.id !== id) {
        return false;
      }
      byPath.delete(path);
      recent.delete(path);
      if (optimistic.get(path)?.id === id) {
        optimistic.delete(path);
      }
      invalidateTagCandidates();
      record({ kind: "remove", path, id });
      notify({ kind: "remove", path });
      return true;
    },

    setOptimistic(path, id, body) {
      const base = byPath.get(path);
      if (base === undefined || base.id !== id) {
        return null;
      }
      tokenSeq += 1;
      optimistic.set(path, { token: tokenSeq, id, body });
      notify({ kind: "upsert", path });
      return tokenSeq;
    },

    clearOptimistic(token) {
      for (const [path, over] of optimistic) {
        if (over.token === token) {
          optimistic.delete(path);
          notify({ kind: "upsert", path });
          return;
        }
      }
    },

    tagCandidates() {
      if (tagCandidatesCache === null) {
        tagCandidatesCache = collectTagCandidates([...byPath.values()]);
      }
      return tagCandidatesCache;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
