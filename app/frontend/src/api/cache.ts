import type { Outcome } from "../shared/call.ts";
import type { Note, TagCandidate } from "../shared/types.ts";

/** 读整库；api/index.ts 传 List()，测试传一个假的。 */
export type ListNotes = () => Promise<Outcome<Note[]>>;

export interface NoteCache {
  /** 重新读整库；并发调用共用同一次请求，不会重复发 List。 */
  load(): Promise<Outcome<void>>;
  all(): Note[];
  /** 按相对库根的路径取一篇。 */
  get(path: string): Note | undefined;
  /** 按 frontmatter 的 id 取一篇；重复 id 时给出先载入的那篇。 */
  getById(id: string): Note | undefined;
  /**
   * 用新副本替换一篇：先认路径，路径不在时再认 id（改标题后路径会变）。
   * 页签按 id 认、副本按路径存，两处索引一起更新。
   */
  replace(note: Note): void;
  /** 外部新增：按路径直接放进副本，不按 id 合并（重复 id 的笔记都要留在目录里）。 */
  add(note: Note): void;
  /** 外部删除：只在路径上确实是这篇 id 时拿掉；返回是否真的删了。 */
  remove(path: string, id: string): boolean;
  /** 删除成功后把这篇从副本里拿掉；副本里没有时返回 false，不通知订阅者。 */
  removeById(id: string): boolean;
  /** 整库标签候选（按篇去重计数、按首次出现顺序）；表单与 S4 共用，不随搜索/筛选缩窄。 */
  tagCandidates(): TagCandidate[];
  subscribe(listener: () => void): () => void;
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

/**
 * 笔记副本的唯一持有者，按 path 建索引。
 * 载入失败时保留上一份副本并原样返回失败，调用方决定怎么提示。
 */
export function createCache(listNotes: ListNotes): NoteCache {
  let byPath = new Map<string, Note>();
  let pending: Promise<Outcome<void>> | null = null;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    load() {
      if (pending !== null) {
        return pending;
      }
      pending = listNotes().then((outcome) => {
        pending = null;
        if (!outcome.ok) {
          return { ok: false, code: outcome.code, message: outcome.message };
        }
        // 空库时桥给的是 []；这里仍挡住形状不对的值，别让一页坏列表拖垮整个界面。
        const notes = Array.isArray(outcome.data) ? outcome.data : [];
        const next = new Map<string, Note>();
        for (const note of notes) {
          next.set(note.path, note);
        }
        byPath = next;
        notify();
        return { ok: true, data: undefined };
      });
      return pending;
    },

    all() {
      return [...byPath.values()];
    },

    get(path) {
      return byPath.get(path);
    },

    getById(id) {
      for (const note of byPath.values()) {
        if (note.id === id) {
          return note;
        }
      }
      return undefined;
    },

    replace(note) {
      // 先按路径认：同一个 id 可能对应两篇（后端会拒绝保存），按 id 找会换错文件。
      let key = byPath.has(note.path) ? note.path : undefined;
      if (key === undefined) {
        for (const [path, existing] of byPath) {
          if (existing.id === note.id) {
            key = path;
            break;
          }
        }
      }
      if (key !== undefined && key !== note.path) {
        byPath.delete(key);
      }
      byPath.set(note.path, note);
      notify();
    },

    add(note) {
      byPath.set(note.path, note);
      notify();
    },

    remove(path, id) {
      const current = byPath.get(path);
      if (current === undefined || current.id !== id) {
        return false;
      }
      byPath.delete(path);
      notify();
      return true;
    },

    removeById(id) {
      for (const [path, note] of byPath) {
        if (note.id === id) {
          byPath.delete(path);
          notify();
          return true;
        }
      }
      return false;
    },

    tagCandidates() {
      return collectTagCandidates([...byPath.values()]);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
