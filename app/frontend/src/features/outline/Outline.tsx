import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ChapterSource } from "../../shared/chapters.ts";
import { Button, Icon, IconButton, Menu } from "../../ui-kit/index.ts";
import { outlineTree } from "./tree.ts";
import "./outline.css";

interface OutlineProps {
  source: ChapterSource;
  visible: boolean;
  tabs: readonly string[];
}

export function Outline({ source, visible, tabs }: OutlineProps) {
  const { note, chapters, current } = useSyncExternalStore(source.subscribe, source.get);
  const [limit, setLimit] = useState(4);
  const [folds, setFolds] = useState(() => new Map<string, Set<string>>());
  const list = useRef<HTMLDivElement>(null);
  const folded = folds.get(note) ?? new Set<string>();
  const { rows, branches, collapsed, active } = outlineTree(chapters, current, limit, folded);

  useLayoutEffect(() => {
    if (Array.from(folds.keys()).some((key) => !tabs.includes(key))) {
      setFolds(new Map([...folds].filter(([key]) => tabs.includes(key))));
    }
  }, [tabs, folds]);

  useLayoutEffect(() => {
    if (visible) list.current?.querySelector('[aria-current="location"]')?.scrollIntoView({ block: "nearest" });
  }, [active, visible, note]);

  function change(next: Set<string>) {
    setFolds(new Map(folds).set(note, next));
  }

  function toggle(key: string) {
    const next = new Set(folded);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    change(next);
  }

  if (!visible) return null;
  return (
    <nav className="outline" aria-label="章节目录">
      <header className="outline__header">
        <strong>章节目录</strong>
        <Menu label="显示层级" items={[1, 2, 3, 4].map((level) => ({
          label: level === 4 ? "显示全部标题" : `显示至 H${level}`,
          checkable: true, active: limit === level, onSelect: () => setLimit(level),
        }))} />
        <IconButton label={collapsed ? "全部展开" : "全部折叠"} disabled={!branches.length}
          onClick={() => change(new Set(collapsed ? [] : branches))}>
          <Icon name={collapsed ? "expand" : "collapse"} />
        </IconButton>
      </header>
      <div className="outline__list" ref={list} key={note}>
        {!rows.length && <p>{chapters.length ? "当前层级无章节" : "暂无章节"}</p>}
        {rows.map((row) => (
          <div key={row.id} className="outline__row" data-level={row.level} data-cover={row.cover}
            data-depth={row.depth}>
            {row.branch ? (
              <IconButton className="outline__fold" label={`${row.expanded ? "折叠" : "展开"}${row.title}`}
                aria-expanded={row.expanded} onClick={() => toggle(row.key)}>
                <Icon name="chevron" size={14} />
              </IconButton>
            ) : <span className="outline__leaf" />}
            <Button className="outline__jump" variant="ghost" title={row.title}
              aria-current={row.id === active ? "location" : undefined} onClick={() => source.jump(row.id)}>
              <span>{row.title}</span>
            </Button>
          </div>
        ))}
      </div>
    </nav>
  );
}
