import { useState } from "react";
import { Icon, Menu } from "../../ui-kit/index.ts";
import type { MenuItem } from "../../ui-kit/index.ts";
import type { NoteTarget } from "../../shared/types.ts";
import type { SelectionModifiers } from "./selection.ts";
import type { NoteRow as NoteRowData } from "./store.ts";

export interface NoteRowProps {
  row: NoteRowData;
  active: boolean;
  /** 视觉缩进档位（0..MAX_TREE_INDENT）；筛选结果恒为 0。 */
  indent: number;
  /** 筛选结果里的所属目录提示（如 `工作 / 会议记录`）；目录树中不传。 */
  folderHint?: string;
  selected: boolean;
  /** 焦点落在这一行时进入 Tab 顺序（roving tabindex）。 */
  tabStop: boolean;
  /** 顶层剪贴板剪切项：降低透明度表示待移动。 */
  cut?: boolean;
  /** 树模式下可发起原生拖拽；忙碌或筛选结果不传。 */
  draggable?: boolean;
  coverUrl: (cover: string) => string;
  /** 左键点击：目录据修饰键决定选择，普通单击（detail ≤ 1）才打开。 */
  onSelect: (target: NoteTarget, modifiers: SelectionModifiers, detail: number) => void;
  onFocus: (target: NoteTarget) => void;
  /** 行尾「更多」与右键共用的一份菜单项；由目录按对象类型组合。 */
  menuItems: readonly MenuItem[];
  onContextMenu: (target: NoteTarget, x: number, y: number) => void;
}

function rowTarget(row: NoteRowData): NoteTarget {
  return { path: row.path, baseMtime: row.mtime };
}

/** 目录树里的紧凑笔记行：小封面、衬线标题与日期；标签和摘要由正文文档区展示，这里不显示。 */
export function NoteRow({
  row,
  active,
  indent,
  folderHint,
  selected,
  tabStop,
  cut = false,
  draggable = false,
  coverUrl,
  onSelect,
  onFocus,
  menuItems,
  onContextMenu,
}: NoteRowProps) {
  /** 加载失败的封面地址；换新封面后地址变了就重新尝试。 */
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = row.cover === undefined || row.cover === "" ? null : coverUrl(row.cover);
  const showCover = cover !== null && failedCover !== cover;
  const folderLabel = folderHint === undefined || folderHint === "" ? null : folderHint;
  const hasMeta = folderLabel !== null || row.day !== "";
  const target = rowTarget(row);

  return (
    <div
      className="note-row"
      data-row
      data-note-key={row.path}
      data-indent={indent}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const rect = event.currentTarget.getBoundingClientRect();
        const x = Math.round(event.clientX === 0 ? rect.left + 24 : event.clientX);
        const y = Math.round(event.clientY === 0 ? rect.top + rect.height / 2 : event.clientY);
        onContextMenu(target, x, y);
      }}
    >
      <button
        type="button"
        className={active ? "note note--on" : "note"}
        aria-current={active ? "page" : undefined}
        tabIndex={tabStop ? 0 : -1}
        data-selected={selected ? "true" : undefined}
        data-cut={cut ? "true" : undefined}
        draggable={draggable}
        onClick={(event) => {
          onSelect(
            target,
            { ctrl: event.ctrlKey || event.metaKey, shift: event.shiftKey },
            event.detail,
          );
        }}
        onFocus={() => onFocus(target)}
      >
        <span
          className="note__thumb"
          aria-hidden="true"
          data-cover={showCover ? "true" : undefined}
        >
          {showCover && cover !== null ? (
            <img
              className="note__thumb-img"
              src={cover}
              alt=""
              loading="lazy"
              draggable={false}
              onError={() => setFailedCover(cover)}
              onLoad={() => setFailedCover(null)}
            />
          ) : (
            <Icon name="note" size={16} strokeWidth={1.8} />
          )}
        </span>
        <span className="note__title" title={row.title}>
          {row.title}
        </span>
        {hasMeta ? (
          <span className="note__meta">
            {folderLabel === null ? null : (
              <span className="note__folder" title={folderLabel}>
                <Icon name="folder" size={11} strokeWidth={1.8} />
                <span className="note__folder-path">{folderLabel}</span>
              </span>
            )}
            {row.day === "" ? null : (
              <time className="note__day" dateTime={new Date(row.mtime).toISOString()}>
                {row.day}
              </time>
            )}
          </span>
        ) : null}
      </button>
      <Menu className="note-row__more" label="笔记更多" items={menuItems} />
    </div>
  );
}
