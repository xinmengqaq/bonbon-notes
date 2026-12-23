import { useState } from "react";
import type { ReactNode } from "react";
import { Button, EmptyState, Icon, IconButton, Menu } from "../../ui-kit/index.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import { FolderRow } from "./FolderRow.tsx";
import { NoteRow } from "./NoteRow.tsx";
import type { FolderRenameView } from "./folderRename.ts";
import { LIBRARY_MENU_ITEMS } from "./menu.ts";
import type { LibraryMenuActionId, LibraryMenuTarget } from "./menu.ts";
import { folderSelectionItem, noteSelectionItem, selectionKey } from "./selection.ts";
import type { SelectionItem, SelectionModifiers, SelectionStore } from "./selection.ts";
import type { LibraryReveal, LibraryView, NoteRow as NoteRowData } from "./store.ts";
import type { TransferOp } from "./transfer.ts";
import { folderLabelOf, treeIndentOf } from "./tree.ts";
import "./library.css";
import "./folder-row.css";
import "./note-row.css";
import "./skeleton.css";
import { useLibraryRows } from "./useLibraryRows.ts";
import { useLibraryLayout } from "./useLibraryLayout.ts";
import { useLibraryMenu } from "./useLibraryMenu.ts";
import { useLibraryDrag } from "./useLibraryDrag.ts";
import type { MenuSession } from "./useLibraryMenu.ts";

/** 无结果空态的恢复动作；由根层按搜索/标签状态选好文案与回调，目录不判断业务。 */
export interface LibraryEmptyAction {
  label: string;
  onClick: () => void;
}

/** Shift+F10 打开焦点行菜单的注册口；由根层快捷键持有 ref，目录负责按当前对象开菜单。 */
export interface LibraryMenuOpenerRef {
  current: ((item: SelectionItem) => void) | null;
}

export interface LibraryProps {
  /** 整库的载入状态；决定骨架、空库和失败。 */
  view: LibraryView;
  /** 整库行（稳定顺序）；目录树与新增行识别都从这里取，不受筛选影响。 */
  allRows: readonly NoteRowData[];
  /** 经搜索和标签筛过的行；筛选模式下平铺显示。 */
  rows: NoteRowData[];
  /** 可信目录枚举的文件夹（含空文件夹）；与笔记路径派生的目录合并进同一棵树。 */
  folders: readonly string[];
  /** 没有搜索词也没有选中标签时为 true：显示目录树；否则显示筛选结果与所属目录提示。 */
  tree: boolean;
  /** 会话内折叠的文件夹路径。 */
  collapsed: ReadonlySet<string>;
  /** 最近一次定位请求；seq 递增时滚动到对应笔记行。 */
  reveal: LibraryReveal | null;
  /** 侧栏当前是否可见；被章节目录遮住时不消费定位请求。 */
  visible?: boolean;
  /** 目录选择的会话状态：选中集合、键盘焦点、锚点分开保存。 */
  selection: SelectionStore;
  /** 正在行内重命名的文件夹与输入状态；由根层持有并编排提交。 */
  renaming?: FolderRenameView | null;
  /** Shift+F10 等根层快捷键打开焦点行菜单的注册口。 */
  menuOpener?: LibraryMenuOpenerRef;
  /** 搜索框，由 search 模块画。 */
  search: ReactNode;
  /** 标签气泡，由 tag-filter 模块画。 */
  tags: ReactNode;
  /** 当前页签对应的目标身份键；同 id 两份文件按路径区分选中态。 */
  activeKey: string | null;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  onOpen: (target: NoteTarget) => void;
  /** 新建一篇（位置由根层按当前选择推导）；目录还在载入或载入失败时不可用。 */
  onCreate: () => void;
  /** 新建文件夹（位置由根层按当前选择推导）；与新建笔记共用工具栏「＋」下拉。 */
  onCreateFolder: () => void;
  /** 手动按最近更新重新排序；不自动随保存重排。 */
  onRefreshOrder: () => void;
  onToggleFolder: (path: string) => void;
  onCollapseAll: () => void;
  onExpandAll: () => void;
  /** 无结果时由根层组合好的唯一恢复按钮；没有筛选时不传。 */
  emptyRecovery?: LibraryEmptyAction;
  /** 菜单动作：回传动作 id 与打开菜单时的对象快照，确认与弹窗归 app。 */
  onMenuAction: (actionId: LibraryMenuActionId, context: LibraryMenuTarget) => void;
  /** 批量删除/移动/复制/粘贴进行中：目录置忙碌，阻止重复触发与打开菜单。 */
  busy?: boolean;
  /** 会话剪贴板是否有可粘贴对象；只影响菜单粘贴项可用状态。 */
  canPaste?: boolean;
  /** 顶层剪切对象的身份键（selectionKey）；对应的文件夹/笔记行显示待移动状态。 */
  cutKeys?: ReadonlySet<string>;
  /** 拖拽投放到文件夹或根目录：由根层复用预检→确认→逐篇保存→一次提交链路。 */
  onDropTransfer?: (op: TransferOp, dest: string, items: readonly SelectionItem[]) => void;
  onRetry: () => void;
}

const NO_CUT_KEYS: ReadonlySet<string> = new Set();

/** 目录：按文件夹树或筛选结果列出笔记，点一行打开页签；筛选与动作分发都是 app 组合出来的。 */
export function Library(props: LibraryProps) {
  const {
    view, rows, folders, tree, selection, renaming = null, search, tags, activeKey, coverUrl, onOpen,
    onCreate, onCreateFolder, emptyRecovery, busy = false, cutKeys = NO_CUT_KEYS, onRetry,
  } = props;
  const model = useLibraryRows(props);
  const {
    body, sortIcon, ready, treeRows, folderPaths, allCollapsed, visibleItemsRef, selectedKeys, tabStopKey,
  } = model;
  const [menu, setMenu] = useState<MenuSession | null>(null);
  const layout = useLibraryLayout(props, model, menu?.open === true);
  const { refreshOrder, toggleAllFolders, toggleFolder } = layout;
  const {
    handleBodyClick, handleBodyContextMenu, openFolderContext, noteMenuItems, openNoteContext,
    contextLabel, contextItems, closeMenu, restoreFocusAfterMenu,
  } = useLibraryMenu(props, model, layout, menu, setMenu);
  const {
    dragHover, finishDrag, handleBodyDragStart, handleBodyDragOver, handleBodyDragLeave, handleBodyDrop,
  } = useLibraryDrag(props, model, layout.captureLayout);

  function handleNoteSelect(
    target: NoteTarget,
    modifiers: SelectionModifiers,
    detail: number,
  ): void {
    if (busy) {
      return;
    }
    const item = noteSelectionItem(target);
    selection.click(item, visibleItemsRef.current, modifiers);
    // Ctrl/Shift 只改选择；普通单击打开，双击第二次不重复打开。
    if (modifiers.ctrl !== true && modifiers.shift !== true && detail <= 1) {
      onOpen(target);
    }
  }

  function handleFolderSelect(path: string, modifiers: SelectionModifiers): void {
    if (busy) {
      return;
    }
    selection.click(folderSelectionItem(path), visibleItemsRef.current, modifiers);
  }

  function handleRowFocus(item: SelectionItem): void {
    clearFocusRing();
    selection.setFocus(item);
  }

  function clearFocusRing(): void {
    const container = body.current;
    if (container === null) {
      return;
    }
    for (const element of container.querySelectorAll<HTMLElement>("[data-focus-ring]")) {
      element.removeAttribute("data-focus-ring");
    }
  }

  return (
    <section className="library" aria-label="目录" aria-busy={busy ? true : undefined}>
      <header className="library__head">
        <h1 className="library__title">
          糖纸
          <span className="library__en">bonbon-notes</span>
        </h1>
        <div className="library__actions">
          <IconButton
            className="library__sort"
            label="刷新排序"
            disabled={view.status !== "ready" || busy}
            onClick={refreshOrder}
          >
            <span className="library__sort-icon" ref={sortIcon} aria-hidden="true">
              <Icon name="refresh" size={15} strokeWidth={1.9} />
            </span>
          </IconButton>
          <IconButton
            className="library__fold"
            label={allCollapsed ? "全部展开" : "全部折叠"}
            disabled={view.status !== "ready" || !tree || folderPaths.length === 0 || busy}
            onClick={toggleAllFolders}
          >
            <Icon name={allCollapsed ? "expand" : "collapse"} size={15} strokeWidth={1.9} />
          </IconButton>
          <Menu
            className="library__new"
            label="新建"
            triggerContent={<Icon name="plus" size={15} strokeWidth={2} />}
            disabled={view.status !== "ready" || busy}
            items={[
              {
                ...LIBRARY_MENU_ITEMS.newNote,
                disabled: view.status !== "ready" || busy,
                onSelect: onCreate,
              },
              {
                ...LIBRARY_MENU_ITEMS.newFolder,
                disabled: view.status !== "ready" || busy,
                onSelect: onCreateFolder,
              },
            ]}
          />
        </div>
      </header>

      {search}
      {tags}

      {/* 空白点击后焦点落在这里，方向键从一个都没有焦点行开始；行内用 roving tabindex。 */}
      <div
        className="library__body"
        ref={body}
        tabIndex={-1}
        aria-busy={busy ? true : undefined}
        data-busy={busy ? "true" : undefined}
        onClick={handleBodyClick}
        onContextMenu={handleBodyContextMenu}
        onPointerDownCapture={() => clearFocusRing()}
        onDragStart={handleBodyDragStart}
        onDragOver={handleBodyDragOver}
        onDragLeave={handleBodyDragLeave}
        onDrop={handleBodyDrop}
        onDragEnd={() => finishDrag()}
      >
        {view.status === "loading" ? <Loading /> : null}

        {view.status === "failed" ? (
          <EmptyState
            icon="warning"
            title="没法读取笔记"
            hint={view.message}
            action={<Button onClick={onRetry}>重试</Button>}
          />
        ) : null}

        {view.status === "ready" &&
        view.rows.length === 0 &&
        !(tree && folders.length > 0) ? (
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

        {view.status === "ready" && (tree ? treeRows.length > 0 : rows.length > 0) ? (
          <div className="library__rows">
            {tree
              ? treeRows.map((item) => {
                  if (item.kind === "folder") {
                    const selectionItem = folderSelectionItem(item.path);
                    const key = selectionKey(selectionItem);
                    return (
                      <FolderRow
                        key={`folder:${item.path}`}
                        path={item.path}
                        name={item.name}
                        expanded={item.expanded}
                        indent={treeIndentOf(item.depth)}
                        selected={selectedKeys.has(key)}
                        tabStop={key === tabStopKey}
                        cut={cutKeys.has(key)}
                        draggable={ready && !busy}
                        dropEffect={
                          dragHover !== null && dragHover.dest === item.path
                            ? dragHover.op
                            : null
                        }
                        renaming={renaming !== null && renaming.path === item.path ? renaming : null}
                        onSelect={handleFolderSelect}
                        onToggle={toggleFolder}
                        onFocus={(path) => handleRowFocus(folderSelectionItem(path))}
                        onContextMenu={openFolderContext}
                      />
                    );
                  }
                  const selectionItem = noteSelectionItem(item.row);
                  const key = selectionKey(selectionItem);
                  return (
                    <NoteRow
                      key={item.row.path}
                      row={item.row}
                      active={noteKey(item.row) === activeKey}
                      indent={treeIndentOf(item.depth)}
                      selected={selectedKeys.has(key)}
                      tabStop={key === tabStopKey}
                      cut={cutKeys.has(key)}
                      draggable={ready && !busy}
                      coverUrl={coverUrl}
                      onSelect={handleNoteSelect}
                      onFocus={(target) => handleRowFocus(noteSelectionItem(target))}
                      menuItems={noteMenuItems(item.row)}
                      onContextMenu={openNoteContext}
                    />
                  );
                })
              : rows.map((row) => {
                  const selectionItem = noteSelectionItem(row);
                  const key = selectionKey(selectionItem);
                  return (
                    <NoteRow
                      key={row.path}
                      row={row}
                      active={noteKey(row) === activeKey}
                      indent={0}
                      folderHint={folderLabelOf(row.path)}
                      selected={selectedKeys.has(key)}
                      tabStop={key === tabStopKey}
                      cut={cutKeys.has(key)}
                      coverUrl={coverUrl}
                      onSelect={handleNoteSelect}
                      onFocus={(target) => handleRowFocus(noteSelectionItem(target))}
                      menuItems={noteMenuItems(row)}
                      onContextMenu={openNoteContext}
                    />
                  );
                })}
          </div>
        ) : null}

        {view.status === "ready" && tree && treeRows.length > 0 ? (
          <div
            className="library__root-drop"
            aria-hidden="true"
            data-drop={dragHover !== null && dragHover.dest === "" ? dragHover.op : undefined}
          />
        ) : null}
      </div>

      {menu === null ? null : (
        <Menu
          label={contextLabel}
          items={contextItems}
          open={menu.open}
          onOpenChange={closeMenu}
          point={menu.point}
          onClosed={restoreFocusAfterMenu}
        />
      )}
    </section>
  );
}

function Loading() {
  return (
    <div className="library__skeleton" aria-busy="true" aria-label="正在载入笔记">
      {Array.from({ length: 10 }, (_, index) => (
        <div className="skeleton" key={index} aria-hidden="true">
          <span className="skeleton__cover" />
          <span className="skeleton__line skeleton__line--title" />
          <span className="skeleton__line skeleton__line--meta" />
        </div>
      ))}
    </div>
  );
}
