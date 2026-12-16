import { useSyncExternalStore } from "react";
import type { TagCandidate } from "../../shared/types.ts";
import { Menu } from "../../ui-kit/index.ts";
import { MAX_PINS, orderTagCandidates, rowTags } from "./store.ts";
import type { TagFilterStore } from "./store.ts";
import "./tag-filter.css";

/**
 * 目录里的标签气泡：顶行放「全部」和最多四个固定标签，其余在「…」的三列网格里。
 * 点亮 = 固定在顶行；顶行标签本体负责筛选，右侧 × 负责取消固定。
 */
export function TagFilter({
  store,
  candidates,
}: {
  store: TagFilterStore;
  candidates: TagCandidate[];
}) {
  const active = useSyncExternalStore(store.subscribe, store.get, store.get);
  const manual = useSyncExternalStore(store.subscribe, store.pins, store.pins);
  const allOn = active === null;
  const tags = orderTagCandidates(candidates);
  // 没手动固定过时按篇数取前四；手动取消一个后就不再自动补位。
  const { visible, overflow } = rowTags(tags, manual ?? tags.slice(0, MAX_PINS));
  const full = visible.length >= MAX_PINS;

  return (
    <div className="chips">
      <div className="chips__tabs" role="group" aria-label="标签">
        <button
          type="button"
          aria-pressed={allOn}
          className={allOn ? "chip chip--all chip--on" : "chip chip--all"}
          onClick={() => store.set(null)}
        >
          全部
        </button>
        {visible.map((tag) => {
          const on = active === tag;
          const classes = ["chip", on ? "chip--on" : "", [...tag].length > 4 ? "chip--long" : ""]
            .filter(Boolean)
            .join(" ");
          return (
            <span key={tag} className={classes}>
              <button
                type="button"
                className="chip__label"
                aria-pressed={on}
                title={tag}
                onClick={() => store.set(tag)}
              >
                {tag}
              </button>
              <button
                type="button"
                className="chip__unpin"
                aria-label={`取消固定 ${tag}`}
                title={`取消固定 ${tag}`}
                onClick={() => store.unpin(tag, visible)}
              >
                ×
              </button>
            </span>
          );
        })}
      </div>
      {overflow ? (
        <Menu
          className="chips__more"
          label="更多标签"
          contentClassName="menu--tag-grid"
          side="bottom"
          align="end"
          items={tags.map((tag) => {
            const pinned = visible.includes(tag);
            const locked = !pinned && full;
            return {
              label: tag,
              active: pinned,
              checkable: true,
              disabled: locked,
              current: active === tag,
              title: locked ? `${tag}（先取消一个已固定的标签）` : tag,
              onSelect: () => store.togglePin(tag, visible),
            };
          })}
        />
      ) : null}
    </div>
  );
}
