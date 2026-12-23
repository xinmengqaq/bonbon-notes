export interface SearchStore {
  get(): string;
  set(query: string): void;
  subscribe(listener: () => void): () => void;
}

/** 目录顶部的搜索词。过滤本身是纯函数 matches，放在这里给 app 组合。 */
export function createSearchStore(): SearchStore {
  let query = "";
  const listeners = new Set<() => void>();

  return {
    get() {
      return query;
    },

    set(next) {
      if (next === query) {
        return;
      }
      query = next;
      for (const listener of listeners) {
        listener();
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

export interface SearchRow {
  searchTitle: string;
  searchTags: string;
  searchBody: string;
  updated: string;
}

/** 空查询算全中；搜索词对标题、标签、正文三个小写字段做包含判断。 */
export function matches(
  row: Pick<SearchRow, "searchTitle" | "searchTags" | "searchBody">,
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return true;
  }
  return (
    row.searchTitle.includes(needle) ||
    row.searchTags.includes(needle) ||
    row.searchBody.includes(needle)
  );
}

/*
 * 有搜索词时的相关性规则（目录无搜索词时保持目录原顺序，不调用这里重排）：
 * 1. 字段权重：标题 300 > 标签 200 > 正文 100，标题命中总排在标签/正文命中之前。
 * 2. 同字段内完全匹配（+20）优先于前缀匹配（+10），都优先于普通包含（+0）。
 * 3. 多个字段都命中取最高分，不累加，避免正文长文反复命中压过标题。
 * 4. 同分按更新时间倒序（新改的在前；坏时间排最后），再相同按传入原顺序稳定兜底。
 * 匹配本身大小写不敏感：字段由目录行预先转小写，查询在这里 trim 并转小写。
 */
const FIELD_TITLE = 300;
const FIELD_TAGS = 200;
const FIELD_BODY = 100;
const QUALITY_EXACT = 20;
const QUALITY_PREFIX = 10;

function fieldScore(text: string, needle: string, weight: number): number {
  if (text === needle) {
    return weight + QUALITY_EXACT;
  }
  if (text.startsWith(needle)) {
    return weight + QUALITY_PREFIX;
  }
  if (text.includes(needle)) {
    return weight;
  }
  return -1;
}

function rowScore(row: SearchRow, needle: string, quality?: number): number {
  return Math.max(
    fieldScore(row.searchTitle, needle, FIELD_TITLE),
    fieldScore(row.searchTags, needle, FIELD_TAGS),
    fieldScore(row.searchBody, needle, FIELD_BODY),
    quality === undefined ? -1 : FIELD_BODY + quality * QUALITY_PREFIX,
  );
}

function timeOf(iso: string): number {
  const time = Date.parse(iso);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * 按搜索相关性排序；空查询（或只有空白）原样返回传入顺序，
 * 所以目录无搜索词时的「最近更新」顺序与手动刷新排序行为不受影响。
 * orderRows 不修改传入数组，不持有副本、不调后端。
 */
export function orderRows<T extends SearchRow>(rows: readonly T[], query: string, scoreOf?: (row:T)=>number | undefined): T[] {
  const needle = query.trim().toLowerCase();
  if (needle === "") {
    return [...rows];
  }
  return rows
    .map((row, index) => ({ row, index, score: rowScore(row, needle, scoreOf?.(row)) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => {
      if (a.score !== b.score) {
        return b.score - a.score;
      }
      const left = timeOf(a.row.updated);
      const right = timeOf(b.row.updated);
      if (left !== right) {
        return left < right ? 1 : -1;
      }
      return a.index - b.index;
    })
    .map((entry) => entry.row);
}
