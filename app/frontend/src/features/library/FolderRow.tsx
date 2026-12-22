import { useEffect, useRef } from "react";
import { Icon } from "../../ui-kit/index.ts";
import type { FolderRenameView } from "./folderRename.ts";
import type { SelectionModifiers } from "./selection.ts";

export interface FolderRowProps {
  /** 工作区根目录下的相对路径，也是展开状态的键。 */
  path: string;
  name: string;
  expanded: boolean;
  /** 视觉缩进档位（0..MAX_TREE_INDENT）。 */
  indent: number;
  selected: boolean;
  /** 焦点落在这一行时进入 Tab 顺序（roving tabindex）。 */
  tabStop: boolean;
  /** 顶层剪贴板剪切项：降低透明度表示待移动。 */
  cut?: boolean;
  /** 树模式下可发起原生拖拽；忙碌、筛选或行内重命名时不传。 */
  draggable?: boolean;
  /** 拖拽悬停时这一行作为投放目标的效果；null/未传不高亮。 */
  dropEffect?: "move" | "copy" | null;
  /** 行内重命名状态；为 null/未传时显示普通文件夹行。 */
  renaming?: FolderRenameView | null;
  onSelect: (path: string, modifiers: SelectionModifiers) => void;
  onToggle: (path: string) => void;
  onFocus: (path: string) => void;
  onContextMenu: (path: string, x: number, y: number) => void;
}

/**
 * 文件夹行：紧凑单行。单击只选中，单击箭头才展开/折叠（不改变选择与焦点），
 * 双击行切换展开折叠；箭头独立成按钮并扩大点击区域，避免和选择行抢点击。
 * 行内重命名时名称位置换成输入框：Enter 提交、Esc 或失焦取消，错误显示在字段下方。
 */
export function FolderRow({
  path,
  name,
  expanded,
  indent,
  selected,
  tabStop,
  cut = false,
  draggable = false,
  dropEffect = null,
  renaming,
  onSelect,
  onToggle,
  onFocus,
  onContextMenu,
}: FolderRowProps) {
  const input = useRef<HTMLInputElement>(null);
  const editing = renaming !== undefined && renaming !== null;

  useEffect(() => {
    if (!editing) {
      return;
    }
    const element = input.current;
    if (element === null) {
      return;
    }
    element.focus();
    element.select();
  }, [editing, path]);

  return (
    <div
      className="folder-row"
      data-row
      data-folder-path={path}
      data-indent={indent}
      data-renaming={editing ? "true" : undefined}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (editing) {
          return;
        }
        const rect = event.currentTarget.getBoundingClientRect();
        const x = Math.round(event.clientX === 0 ? rect.left + 24 : event.clientX);
        const y = Math.round(event.clientY === 0 ? rect.top + rect.height / 2 : event.clientY);
        onContextMenu(path, x, y);
      }}
    >
      <button
        type="button"
        className="folder-row__toggle"
        aria-expanded={expanded}
        aria-label={expanded ? `折叠 ${name}` : `展开 ${name}`}
        tabIndex={-1}
        onMouseDown={(event) => {
          // 点箭头不抢行焦点，也不改变已有选择。
          event.preventDefault();
        }}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(path);
        }}
      >
        <span className="folder-row__chevron" aria-hidden="true">
          <Icon name="chevron" size={14} />
        </span>
      </button>
      {renaming !== undefined && renaming !== null ? (
        <div className="folder-row__edit" data-selected={selected ? "true" : undefined}>
          <span className="folder-row__icon" aria-hidden="true">
            <Icon name="folder" size={14} strokeWidth={1.8} />
          </span>
          <div className="folder-row__edit-body">
            <input
              ref={input}
              className="field__input folder-row__rename-input"
              value={renaming.name}
              aria-label={`重命名 ${name}`}
              aria-invalid={renaming.invalid ? true : undefined}
              readOnly={renaming.pending}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => renaming.onChange(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) {
                  return;
                }
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!renaming.pending) {
                    renaming.onCancel("escape");
                  }
                  return;
                }
                if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  if (!renaming.pending) {
                    renaming.onSubmit();
                  }
                }
              }}
              onBlur={() => {
                if (!renaming.pending) {
                  renaming.onCancel("blur");
                }
              }}
            />
            {renaming.error === null ? null : (
              <div className="folder-row__rename-error" role="alert">
                {renaming.error}
              </div>
            )}
          </div>
        </div>
      ) : (
        <button
          type="button"
          className="folder-row__button"
          tabIndex={tabStop ? 0 : -1}
          data-selected={selected ? "true" : undefined}
          data-cut={cut ? "true" : undefined}
          data-drop={dropEffect ?? undefined}
          draggable={draggable}
          onClick={(event) => {
            onSelect(path, {
              ctrl: event.ctrlKey || event.metaKey,
              shift: event.shiftKey,
            });
          }}
          onDoubleClick={() => onToggle(path)}
          onFocus={() => onFocus(path)}
        >
          <span className="folder-row__icon" aria-hidden="true">
            <Icon name="folder" size={14} strokeWidth={1.8} />
          </span>
          <span className="folder-row__name" title={name}>
            {name}
          </span>
        </button>
      )}
    </div>
  );
}
