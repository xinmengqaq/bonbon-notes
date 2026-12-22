import { useEffect, useRef, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { Button, Dialog, Icon } from "../../ui-kit/index.ts";
import type { FolderPickerRow, FolderPickerStore } from "./folderPicker.ts";
import {
  pickerCreateDepth,
  pickerIndentOf,
  pickerRows,
} from "./folderPicker.ts";
import { folderPathLabel } from "./tree.ts";
import "./folderPicker.css";

export interface FolderPickerProps {
  store: FolderPickerStore;
  /** 用户选定目标并点确认；由根层关闭窗口并进入预检。 */
  onConfirm: (dest: string) => void;
  /** 取消/Esc 关闭窗口；由根层归还目录焦点。 */
  onCancel?: () => void;
  /** 窗口内新建文件夹成功后通知根层重取目录列表。 */
  onFolderCreated?: (path: string) => void;
}

/**
 * 移动/复制目标选择：只列文件夹（含空文件夹与嵌套），用缩进和展开表达层级；
 * 自身/后代与移动的原位置禁用，支持在所选目录下就地新建并选中新文件夹。
 */
export function FolderPicker({ store, onConfirm, onCancel, onFolderCreated }: FolderPickerProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const tree = useRef<HTMLDivElement>(null);
  const createInput = useRef<HTMLInputElement>(null);
  const newButton = useRef<HTMLButtonElement>(null);
  const creatingComposing = useRef(false);
  const hadCreating = useRef(false);
  const creatingParent = state.creating === null ? null : state.creating.parent;

  // 打开后把初始焦点放在第一个可选目录行，不让通用 Dialog 的首次聚焦落到折叠箭头上。
  useEffect(() => {
    if (!state.open) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      const active = document.activeElement;
      if (
        active instanceof HTMLElement &&
        active.closest(".folder-picker") !== null &&
        !active.classList.contains("folder-picker__toggle")
      ) {
        return;
      }
      tree.current
        ?.querySelector<HTMLButtonElement>(".folder-picker__item:not(:disabled)")
        ?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [state.open]);

  useEffect(() => {
    if (creatingParent === null || createInput.current === null) {
      return;
    }
    creatingComposing.current = false;
    createInput.current.focus();
    createInput.current.select();
  }, [creatingParent, state.selected]);

  // 取消行内新建后输入行卸载，焦点回到触发它的「新建文件夹」按钮；新建成功由 create() 聚焦新行。
  useEffect(() => {
    const wasCreating = hadCreating.current;
    hadCreating.current = state.creating !== null;
    if (!wasCreating || state.creating !== null || !state.open) {
      return;
    }
    const active = document.activeElement;
    if (active === null || active === document.body || !active.isConnected) {
      newButton.current?.focus();
    }
  }, [state.creating, state.open]);

  const op = state.op;
  const rows =
    op === null
      ? []
      : pickerRows(state.folders, state.collapsed, op, state.items);
  const disabled = state.selected === null || state.creating !== null;

  function cancel(): void {
    if (state.creating?.pending === true) {
      return;
    }
    store.close();
    onCancel?.();
  }

  function confirm(): void {
    if (disabled || state.selected === null) {
      return;
    }
    onConfirm(state.selected);
  }

  async function create(): Promise<void> {
    if (state.creating === null || state.creating.pending) {
      return;
    }
    const path = await store.submitCreate();
    if (path === null) {
      return;
    }
    onFolderCreated?.(path);
    window.requestAnimationFrame(() => {
      const row = tree.current?.querySelector<HTMLButtonElement>(
        `.folder-picker__item[data-picker-path="${CSS.escape(path)}"]`,
      );
      row?.focus();
    });
  }

  const createRow =
    state.creating === null || op === null ? null : (
      <div
        key="creating"
        className="folder-picker__creating"
        data-indent={pickerIndentOf(pickerCreateDepth(rows, state.creating.parent))}
      >
        <form
          className="folder-picker__create-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (creatingComposing.current) {
              return;
            }
            void create();
          }}
        >
          <input
            ref={createInput}
            className="field__input folder-picker__create-input"
            aria-label="新文件夹名称"
            placeholder="新文件夹名称"
            value={state.creating.name}
            aria-invalid={state.creating.errorField === "name" ? true : undefined}
            readOnly={state.creating.pending}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => store.setCreateName(event.target.value)}
            onCompositionStart={() => {
              creatingComposing.current = true;
            }}
            onCompositionEnd={() => {
              creatingComposing.current = false;
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) {
                if (event.key === "Escape") {
                  event.stopPropagation();
                }
                return;
              }
              if (event.key === "Escape") {
                event.preventDefault();
                event.stopPropagation();
                if (state.creating?.pending !== true) {
                  store.cancelCreate();
                }
              }
            }}
          />
          <Button
            variant="secondary"
            type="submit"
            className="folder-picker__create-submit"
            disabled={state.creating.pending}
          >
            {state.creating.pending ? "新建中…" : "新建"}
          </Button>
          <Button
            variant="ghost"
            type="button"
            className="folder-picker__create-cancel"
            disabled={state.creating.pending}
            onClick={() => store.cancelCreate()}
          >
            取消
          </Button>
        </form>
        {state.creating.error === null ? null : (
          <div className="folder-picker__create-error" role="alert">
            {state.creating.error}
          </div>
        )}
      </div>
    );

  const treeRows: ReactNode[] = [];
  const creatingRow = state.creating === null ? null : createRow;
  let insertedCreating = false;
  for (const row of rows) {
    treeRows.push(
      <PickerRow
        key={`folder:${row.path}`}
        row={row}
        selected={state.selected === row.path}
        onToggle={() => store.toggle(row.path)}
        onSelect={() => store.select(row.path)}
      />,
    );
    if (creatingRow !== null && state.creating !== null && row.path === state.creating.parent) {
      treeRows.push(creatingRow);
      insertedCreating = true;
    }
  }
  if (creatingRow !== null && !insertedCreating) {
    treeRows.push(creatingRow);
  }

  return (
    <Dialog
      open={state.open}
      title={op === "copy" ? "复制到…" : "移动到…"}
      onOpenChange={(open) => {
        if (!open) {
          cancel();
        }
      }}
    >
      <div className="folder-picker">
        <div className="folder-picker__tree" ref={tree} role="tree" aria-label="目标文件夹">
          {treeRows}
        </div>

        <div className="folder-picker__meta">
          <Button
            ref={newButton}
            variant="secondary"
            className="folder-picker__new"
            disabled={state.creating !== null}
            onClick={() => store.startCreate()}
          >
            <Icon name="plus" size={14} strokeWidth={1.9} />
            新建文件夹
          </Button>
          <span className="folder-picker__target">
            目标：{state.selected === null ? "未选择" : folderPathLabel(state.selected)}
          </span>
        </div>

        <div className="folder-picker__actions">
          <Button
            variant="secondary"
            type="button"
            disabled={state.creating?.pending === true}
            onClick={cancel}
          >
            取消
          </Button>
          <Button variant="primary" type="button" disabled={disabled} onClick={confirm}>
            {op === "copy" ? "复制到这里" : "移动到这里"}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function PickerRow({
  row,
  selected,
  onToggle,
  onSelect,
}: {
  row: FolderPickerRow;
  selected: boolean;
  onToggle: () => void;
  onSelect: () => void;
}) {
  return (
    <div
      className="folder-picker__row"
      role="treeitem"
      aria-level={row.depth + 1}
      aria-selected={selected}
      aria-expanded={row.hasChildren ? row.expanded : undefined}
      data-indent={pickerIndentOf(row.depth)}
      data-selected={selected ? "true" : undefined}
      data-disabled={row.disabled ? "true" : undefined}
    >
      <button
        type="button"
        className="folder-picker__toggle"
        tabIndex={-1}
        aria-label={row.expanded ? `折叠 ${row.name}` : `展开 ${row.name}`}
        disabled={!row.hasChildren}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onToggle}
      >
        {row.hasChildren ? (
          <span className="folder-picker__chevron" aria-hidden="true">
            <Icon name="chevron" size={14} />
          </span>
        ) : null}
      </button>
      <button
        type="button"
        className="folder-picker__item"
        data-picker-path={row.path}
        disabled={row.disabled}
        onClick={onSelect}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || !row.hasChildren) {
            return;
          }
          if (
            (event.key === "ArrowLeft" && row.expanded) ||
            (event.key === "ArrowRight" && !row.expanded)
          ) {
            event.preventDefault();
            onToggle();
          }
        }}
      >
        <span className="folder-picker__icon" aria-hidden="true">
          <Icon name="folder" size={14} strokeWidth={1.8} />
        </span>
        <span className="folder-picker__name" title={row.name}>
          {row.name}
        </span>
      </button>
    </div>
  );
}
