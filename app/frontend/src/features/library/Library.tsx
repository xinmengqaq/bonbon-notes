import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Button, EmptyState, Icon, IconButton, Menu, Tag, staggerRows } from "../../ui-kit/index.ts";
import type { LibraryView, NoteMenuAction, NoteRow } from "./store.ts";
import "./library.css";

export interface LibraryProps {
  /** 整库的载入状态；决定骨架、空库和失败。 */
  view: LibraryView;
  /** 经搜索和标签筛过的行。 */
  rows: NoteRow[];
  /** 搜索框，由 search 模块画。 */
  search: ReactNode;
  /** 标签气泡，由 tag-filter 模块画。 */
  tags: ReactNode;
  /** 当前页签对应的笔记 id；选中态比的是 id。 */
  activeId: string | null;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  onOpen: (id: string) => void;
  /** 行尾「更多」里的编辑；由 app 决定打开哪篇。 */
  onEdit: (id: string) => void;
  /** 新建一篇；目录还在载入或载入失败时按钮不可用。 */
  onCreate: () => void;
  /** 复制一份；副本由 app 插进目录，不切当前页。 */
  onDuplicate: (id: string) => void;
  /** 删除；确认与提示由 app 管。 */
  onDelete: (id: string) => void;
  /** 行右键：后端弹原生菜单，这里只把选中的动作交回来。 */
  onNoteMenu: (id: string, x: number, y: number) => Promise<NoteMenuAction | null>;
  onRetry: () => void;
}

/** 目录：列出整库的笔记，点一行打开页签；筛选是 app 组合出来的。 */
export function Library({
  view,
  rows,
  search,
  tags,
  activeId,
  coverUrl,
  onOpen,
  onEdit,
  onCreate,
  onDuplicate,
  onDelete,
  onNoteMenu,
  onRetry,
}: LibraryProps) {
  const body = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (view.status === "ready" && body.current !== null) {
      staggerRows(body.current);
    }
  }, [view.status]);

  return (
    <section className="library" aria-label="目录">
      <header className="library__head">
        <h1 className="library__title">
          糖纸
          <span className="library__en">sugar wrap</span>
        </h1>
        <IconButton
          className="library__new"
          label="写一页"
          disabled={view.status !== "ready"}
          onClick={onCreate}
        >
          <Icon name="plus" size={15} strokeWidth={2} />
        </IconButton>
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
          <EmptyState icon="cloud" title="没有找到" />
        ) : null}

        {view.status === "ready" && rows.length > 0 ? (
          <div className="library__rows">
            {rows.map((row) => (
              <Note
                key={row.path}
                row={row}
                active={row.id === activeId}
                coverUrl={coverUrl}
                onOpen={onOpen}
                onEdit={onEdit}
                onDuplicate={onDuplicate}
                onDelete={onDelete}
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
  onEdit,
  onDuplicate,
  onDelete,
  onNoteMenu,
}: {
  row: NoteRow;
  active: boolean;
  coverUrl: (cover: string) => string;
  onOpen: (id: string) => void;
  onEdit: (id: string) => void;
  onDuplicate: (id: string) => void;
  onDelete: (id: string) => void;
  onNoteMenu: (id: string, x: number, y: number) => Promise<NoteMenuAction | null>;
}) {
  /** 加载失败的封面地址；换新封面后地址变了就重新尝试。 */
  const [failedCover, setFailedCover] = useState<string | null>(null);
  const cover = row.cover === undefined || row.cover === "" ? null : coverUrl(row.cover);

  return (
    <div
      className="note-row"
      data-row
      onContextMenu={(event) => {
        // 右键交给 mygo 的原生菜单；默认的 WebView 菜单是英文的，也不带笔记动作。
        event.preventDefault();
        const rect = event.currentTarget.getBoundingClientRect();
        const x = Math.round(event.clientX === 0 ? rect.left + 24 : event.clientX);
        const y = Math.round(event.clientY === 0 ? rect.top + rect.height / 2 : event.clientY);
        void onNoteMenu(row.id, x, y).then((action) => {
          if (action === "edit") {
            onEdit(row.id);
          } else if (action === "duplicate") {
            onDuplicate(row.id);
          } else if (action === "delete") {
            onDelete(row.id);
          }
        });
      }}
    >
      <button
        type="button"
        className={active ? "note note--on" : "note"}
        aria-current={active ? "page" : undefined}
        onClick={() => onOpen(row.id)}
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
        items={[
          { label: "编辑", onSelect: () => onEdit(row.id) },
          { label: "复制一份", onSelect: () => onDuplicate(row.id) },
          { label: "删除", onSelect: () => onDelete(row.id) },
        ]}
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
