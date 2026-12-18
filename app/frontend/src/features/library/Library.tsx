import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  Tag,
  animateRowsEnter,
  animateRowsToPositions,
  captureRowPositions,
  spinOnce,
  staggerRows,
} from "../../ui-kit/index.ts";
import type { RowPositions } from "../../ui-kit/index.ts";
import type { LibraryView, NoteRow } from "./store.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import "./library.css";

/** 目录菜单里的一个动作：id 交给 app 的动作表，目录不判断业务。 */
export interface NoteActionItem {
  id: string;
  label: string;
}

/** 无结果空态的恢复动作；由根层按搜索/标签状态选好文案与回调，目录不判断业务。 */
export interface LibraryEmptyAction {
  label: string;
  onClick: () => void;
}

export interface LibraryProps {
  /** 整库的载入状态；决定骨架、空库和失败。 */
  view: LibraryView;
  /** 整库行（稳定顺序）；只用于识别真正新增的行，不受筛选影响。 */
  allRows: readonly NoteRow[];
  /** 经搜索和标签筛过的行。 */
  rows: NoteRow[];
  /** 搜索框，由 search 模块画。 */
  search: ReactNode;
  /** 标签气泡，由 tag-filter 模块画。 */
  tags: ReactNode;
  /** 当前页签对应的目标身份键；同 id 两份文件按路径区分选中态。 */
  activeKey: string | null;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  onOpen: (target: NoteTarget) => void;
  /** 新建一篇；目录还在载入或载入失败时按钮不可用。 */
  onCreate: () => void;
  /** 手动按最近更新重新排序；不自动随保存重排。 */
  onRefreshOrder: () => void;
  /** 无结果时由根层组合好的唯一恢复按钮；没有筛选时不传。 */
  emptyRecovery?: LibraryEmptyAction;
  /** 笔记动作（编辑 / 复制一份 / 删除），由 app 从动作表传入。 */
  noteActions: readonly NoteActionItem[];
  /** 菜单选中动作：回传动作 id 与点击行的目标快照，确认与弹窗归 app。 */
  onAction: (actionId: string, target: NoteTarget) => void;
  /** 行右键：捕获行的目标快照后弹原生菜单，结果交回 app 走同一个动作表。 */
  onNoteMenu: (target: NoteTarget, x: number, y: number) => void;
  onRetry: () => void;
}

function rowTarget(row: NoteRow): NoteTarget {
  return { id: row.id, path: row.path, baseMtime: row.mtime };
}

/** 目录：列出整库的笔记，点一行打开页签；筛选与动作分发都是 app 组合出来的。 */
export function Library({
  view,
  allRows,
  rows,
  search,
  tags,
  activeKey,
  coverUrl,
  onOpen,
  onCreate,
  onRefreshOrder,
  emptyRecovery,
  noteActions,
  onAction,
  onNoteMenu,
  onRetry,
}: LibraryProps) {
  const body = useRef<HTMLDivElement>(null);
  const sortIcon = useRef<HTMLSpanElement>(null);
  const knownKeys = useRef(new Set<string>());
  const readyEntered = useRef(false);
  const pendingReorder = useRef<RowPositions | null>(null);
  const ready = view.status === "ready";

  useLayoutEffect(() => {
    if (!ready) {
      readyEntered.current = false;
      knownKeys.current = new Set();
      pendingReorder.current = null;
      return;
    }
    const currentAll = new Set(allRows.map((row) => row.path));
    if (!readyEntered.current) {
      readyEntered.current = true;
      knownKeys.current = currentAll;
      if (body.current !== null) {
        staggerRows(body.current);
      }
    } else {
      const fresh = new Set([...currentAll].filter((path) => !knownKeys.current.has(path)));
      knownKeys.current = currentAll;
      if (fresh.size > 0 && body.current !== null) {
        const entering = [
          ...body.current.querySelectorAll<HTMLElement>(".note-row"),
        ].filter(
          (element) =>
            element.dataset.noteKey !== undefined && fresh.has(element.dataset.noteKey),
        );
        animateRowsEnter(entering);
      }
    }
    const before = pendingReorder.current;
    if (before !== null) {
      pendingReorder.current = null;
      animateRowsToPositions(body.current, before, ".note-row");
    }
  }, [ready, allRows]);

  function refreshOrder(): void {
    if (body.current !== null) {
      pendingReorder.current = captureRowPositions(body.current, ".note-row");
    }
    if (sortIcon.current !== null) {
      spinOnce(sortIcon.current);
    }
    onRefreshOrder();
  }

  return (
    <section className="library" aria-label="目录">
      <header className="library__head">
        <h1 className="library__title">
          糖纸
          <span className="library__en">sugar wrap</span>
        </h1>
        <div className="library__actions">
          <IconButton
            className="library__sort"
            label="刷新排序"
            disabled={view.status !== "ready"}
            onClick={refreshOrder}
          >
            <span className="library__sort-icon" ref={sortIcon} aria-hidden="true">
              <Icon name="refresh" size={15} strokeWidth={1.9} />
            </span>
          </IconButton>
          <IconButton
            className="library__new"
            label="写一页"
            disabled={view.status !== "ready"}
            onClick={onCreate}
          >
            <Icon name="plus" size={15} strokeWidth={2} />
          </IconButton>
        </div>
      </header>

      {search}
      {tags}

      {/* 目录本身可聚焦，隐藏滚动条后仍能用 PageUp/PageDown/Home/End 翻。 */}
      <div className="library__body" ref={body} tabIndex={0}>
        {view.status === "loading" ? <Loading /> : null}

        {view.status === "failed" ? (
          <EmptyState
            icon="warning"
            title="没法读取笔记"
            hint={view.message}
            action={<Button onClick={onRetry}>重试</Button>}
          />
        ) : null}

        {view.status === "ready" && view.rows.length === 0 ? (
          <EmptyState
            icon="note"
            title="还没有笔记"
            hint="放进这个文件夹的 .md 会出现在这里。"
            action={
              <Button variant="primary" onClick={onCreate}>
                写一页
              </Button>
            }
          />
        ) : null}

        {view.status === "ready" && view.rows.length > 0 && rows.length === 0 ? (
          <EmptyState
            icon="cloud"
            title="没有找到"
            action={
              emptyRecovery === undefined ? undefined : (
                <Button variant="primary" onClick={emptyRecovery.onClick}>
                  {emptyRecovery.label}
                </Button>
              )
            }
          />
        ) : null}

        {view.status === "ready" && rows.length > 0 ? (
          <div className="library__rows">
            {rows.map((row) => (
              <Note
                key={row.path}
                row={row}
                active={noteKey(row) === activeKey}
                coverUrl={coverUrl}
                onOpen={onOpen}
                actions={noteActions}
                onAction={onAction}
                onNoteMenu={onNoteMenu}
              />
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

function Note({
  row,
  active,
  coverUrl,
  onOpen,
  actions,
  onAction,
  onNoteMenu,
}: {
  row: NoteRow;
  active: boolean;
  coverUrl: (cover: string) => string;
  onOpen: (target: NoteTarget) => void;
  actions: readonly NoteActionItem[];
  onAction: (actionId: string, target: NoteTarget) => void;
  onNoteMenu: (target: NoteTarget, x: number, y: number) => void;
}) {
  /** 加载失败的封面地址；换新封面后地址变了就重新尝试。 */
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = row.cover === undefined || row.cover === "" ? null : coverUrl(row.cover);
  const target = rowTarget(row);

  return (
    <div
      className="note-row"
      data-row
      data-note-key={row.path}
      onContextMenu={(event) => {
        // 右键交给 mygo 的原生菜单；默认的 WebView 菜单是英文的，也不带笔记动作。
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const x = Math.round(event.clientX === 0 ? rect.left + 24 : event.clientX);
        const y = Math.round(event.clientY === 0 ? rect.top + rect.height / 2 : event.clientY);
        onNoteMenu(target, x, y);
      }}
    >
      <button
        type="button"
        className={active ? "note note--on" : "note"}
        aria-current={active ? "page" : undefined}
        onClick={() => onOpen(target)}
      >
        <span className="note__cover" aria-hidden="true">
          {cover === null ? null : (
            <img
              className="note__cover-img"
              src={cover}
              alt=""
              loading="lazy"
              draggable={false}
              data-broken={failedCover === cover ? "true" : undefined}
              onError={() => setFailedCover(cover)}
              onLoad={() => setFailedCover(null)}
            />
          )}
        </span>
        <span className="note__main">
          <span className="note__top">
            <span className="note__title" title={row.title}>
              {row.title}
            </span>
            {row.day === "" ? null : (
              <time className="note__day" dateTime={row.updated}>
                {row.day}
              </time>
            )}
          </span>
          {row.excerpt === "" ? null : <span className="note__excerpt">{row.excerpt}</span>}
          {row.tags.length === 0 ? null : (
            <span className="note__tags">
              {row.tags.slice(0, 2).map((tag, index) => (
                <Tag key={`${tag}-${index}`} title={tag}>
                  {tag}
                </Tag>
              ))}
            </span>
          )}
        </span>
      </button>
      <Menu
        className="note-row__more"
        label="笔记更多"
        items={actions.map((action) => ({
          label: action.label,
          onSelect: () => onAction(action.id, target),
        }))}
      />
    </div>
  );
}

function Loading() {
  return (
    <div className="library__skeleton" aria-busy="true" aria-label="正在载入笔记">
      {Array.from({ length: 7 }, (_, index) => (
        <div className="skeleton" key={index} aria-hidden="true">
          <span className="skeleton__cover" />
          <span className="skeleton__lines">
            <span className="skeleton__line skeleton__line--title" />
            <span className="skeleton__line" />
          </span>
        </div>
      ))}
    </div>
  );
}
