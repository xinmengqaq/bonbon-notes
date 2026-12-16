import { collectTagCandidates } from "../../api/cache.ts";
import type { TagCandidate } from "../../shared/types.ts";

export interface TagFilterStore {
  /** null = 全部。 */
  get(): string | null;
  set(tag: string | null): void;
  /** 整库标签列表更新后由根层传入：选中标签已不存在时回「全部」。 */
  syncAvailable(tags: string[]): void;
  /** 用户手动固定的标签；null = 还没手动固定，顶行显示默认前四。 */
  pins(): string[] | null;
  /**
   * 点亮或熄灭一个标签。
   * current 是当前实际显示在顶行的固定集合，最多 MAX_PINS 个。
   */
  togglePin(tag: string, current: string[]): void;
  /** 取消顶行一个固定标签；current 同 togglePin。 */
  unpin(tag: string, current: string[]): void;
  subscribe(listener: () => void): () => void;
}

/** 目录里选中的标签；选项由 collectTags 从笔记汇总。 */
export function createTagFilterStore(): TagFilterStore {
  let tag: string | null = null;
  let pinned: string[] | null = null;
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      listener();
    }
  }

  function apply(nextPins: string[], clearTag: boolean): void {
    pinned = nextPins;
    if (clearTag) {
      tag = null;
    }
    notify();
  }

  return {
    get() {
      return tag;
    },

    set(next) {
      if (next === tag) {
        return;
      }
      tag = next;
      notify();
    },

    syncAvailable(tags) {
      // 只在全库确认没有这个标签时回退；搜索无结果、暂时加载中不能走到这里清空选中。
      if (tag === null || tags.includes(tag)) {
        return;
      }
      tag = null;
      notify();
    },

    pins() {
      return pinned;
    },

    togglePin(pin, current) {
      const base = [...new Set(current)];
      if (base.includes(pin)) {
        apply(
          base.filter((value) => value !== pin),
          tag === pin,
        );
        return;
      }
      if (base.length >= MAX_PINS) {
        return;
      }
      apply([...base, pin], false);
    },

    unpin(pin, current) {
      const base = [...new Set(current)];
      const next = base.filter((value) => value !== pin);
      if (next.length === base.length) {
        return;
      }
      apply(next, tag === pin);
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
 * 标签气泡选项：用得多在前；次数一样时按第一次出现的顺序。
 * 计数按篇：同一篇里重复的标签只算一次，空白标签不出现。
 */
export function orderTagCandidates(candidates: TagCandidate[]): string[] {
  return candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((a, b) => b.candidate.count - a.candidate.count || a.index - b.index)
    .map(({ candidate }) => candidate.tag);
}

export function collectTags(rows: { tags: string[] }[]): string[] {
  return orderTagCandidates(collectTagCandidates(rows));
}

/** 选「全部」时全中；否则笔记必须带这个标签。比较前对磁盘上读到的标签做同样的 trim。 */
export function matchesTag(row: { tags: string[] }, tag: string | null): boolean {
  return tag === null || row.tags.some((value) => value.trim() === tag);
}

/** 一行里「全部」之外最多固定几个标签；其余都是没显示在顶行的。 */
export const MAX_PINS = 4;

export interface TagRow {
  /** 气泡顺序：「全部」由组件固定在最前，这里只给后面的固定标签。 */
  visible: string[];
  /** 是否还有标签没显示在顶行。 */
  overflow: boolean;
}

/**
 * 取顶行标签气泡：按固定集合的顺序，只留现在还存在的标签。
 * 固定集合里已经不在标签列表里的项会被跳过，不会自动补位。
 */
export function rowTags(tags: string[], pinned: string[]): TagRow {
  const known = new Set(tags);
  const visible: string[] = [];
  for (const tag of pinned) {
    if (visible.length >= MAX_PINS) {
      break;
    }
    if (known.has(tag) && !visible.includes(tag)) {
      visible.push(tag);
    }
  }
  const shown = new Set(visible);
  return { visible, overflow: tags.some((tag) => !shown.has(tag)) };
}
