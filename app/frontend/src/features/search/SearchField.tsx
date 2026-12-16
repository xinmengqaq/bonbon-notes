import { useSyncExternalStore } from "react";
import { Icon } from "../../ui-kit/index.ts";
import type { SearchStore } from "./store.ts";
import "./search.css";

/** 目录顶部的搜索框；值归 store，过滤由 app 用 matches 组合。 */
export function SearchField({ store }: { store: SearchStore }) {
  const query = useSyncExternalStore(store.subscribe, store.get, store.get);

  return (
    <label className="find">
      <Icon name="search" size={13} />
      <input
        type="text"
        value={query}
        onChange={(event) => store.set(event.target.value)}
        placeholder="找一页…"
        aria-label="搜索"
        autoComplete="off"
        spellCheck={false}
      />
    </label>
  );
}
