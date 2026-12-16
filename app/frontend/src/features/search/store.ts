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

/** 空查询算全中；搜索词对标题、标签、正文合成的 searchText 做包含判断。 */
export function matches(row: { searchText: string }, query: string): boolean {
  const needle = query.trim().toLowerCase();
  return needle === "" || row.searchText.includes(needle);
}
