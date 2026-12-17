import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { Dialog, Icon } from "../../ui-kit/index.ts";
import { paletteRows } from "./commands.ts";
import type { PaletteCommand, PaletteNote, PaletteRow } from "./commands.ts";
import "./palette.css";

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: readonly PaletteCommand[];
  notes: readonly PaletteNote[];
  /** 执行选中的命令；命令动作由根层交给动作表。 */
  onRunCommand: (id: string) => void;
  /** 打开选中的笔记；与目录点击走同一根层流程。 */
  onOpenNote: (id: string) => void;
}

/**
 * 命令面板：顶部搜索框 + 命令/笔记结果列表。
 * 匹配排序归 commands.ts 纯函数；外观复用 ui-kit Dialog，动效随 Dialog 的集中预设。
 */
export function CommandPalette({
  open,
  onOpenChange,
  commands,
  notes,
  onRunCommand,
  onOpenNote,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const rows = useMemo(() => paletteRows(commands, notes, query), [commands, notes, query]);
  const listId = useId();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLUListElement | null>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  const currentIndex = rows.length === 0 ? -1 : Math.min(activeIndex, rows.length - 1);
  const activeRow = currentIndex >= 0 ? rows[currentIndex] : undefined;

  useEffect(() => {
    if (open) {
      if (!wasOpen.current) {
        const active = document.activeElement;
        previousFocus.current =
          active instanceof HTMLElement && active !== document.body ? active : null;
        wasOpen.current = true;
        setQuery("");
        setActiveIndex(0);
      }
      const timer = window.setTimeout(() => {
        inputRef.current?.focus();
      }, 0);
      return () => window.clearTimeout(timer);
    }
    if (!wasOpen.current) {
      return;
    }
    wasOpen.current = false;
    const restore = previousFocus.current;
    previousFocus.current = null;
    if (restore === null) {
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      if (!restore.isConnected) {
        return;
      }
      // 选中的命令若打开了弹窗（设置/表单/确认框），焦点交给弹窗，不抢回旧元素；
      // 正在退场的旧弹窗带 data-exiting，不算新打开的弹窗。
      if (
        document.querySelector(
          '[role="dialog"]:not([data-exiting="true"]), [role="alertdialog"]:not([data-exiting="true"])',
        ) !== null
      ) {
        return;
      }
      restore.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  useEffect(() => {
    if (!open || currentIndex < 0) {
      return;
    }
    listRef.current
      ?.querySelector<HTMLElement>('[data-active="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [open, currentIndex, rows.length]);

  function select(row: PaletteRow): void {
    onOpenChange(false);
    if (row.kind === "command") {
      onRunCommand(row.id);
    } else {
      onOpenNote(row.id);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.nativeEvent.isComposing) {
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (rows.length > 0) {
        setActiveIndex((currentIndex + 1) % rows.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (rows.length > 0) {
        setActiveIndex((currentIndex - 1 + rows.length) % rows.length);
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      if (activeRow !== undefined) {
        select(activeRow);
      }
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onOpenChange(false);
    }
  }

  return (
    <Dialog
      open={open}
      title="命令面板"
      titleHidden
      size="palette"
      onOpenChange={onOpenChange}
    >
      <div className="palette">
        <label className="palette__search">
          <Icon name="search" size={15} />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="搜索命令或笔记…"
            aria-label="搜索命令或笔记"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={
              activeRow === undefined ? undefined : `${listId}-row-${currentIndex}`
            }
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <ul className="palette__list" id={listId} role="listbox" aria-label="命令和笔记" ref={listRef}>
          {rows.length === 0 ? (
            <li className="palette__empty" role="presentation">
              没有匹配的命令或笔记
            </li>
          ) : (
            rows.map((row, index) => {
              const active = index === currentIndex;
              return (
                <li
                  key={row.key}
                  id={`${listId}-row-${index}`}
                  role="option"
                  aria-selected={active}
                  className={active ? "palette__row palette__row--on" : "palette__row"}
                  data-active={active ? "true" : undefined}
                  onMouseEnter={() => setActiveIndex(index)}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => select(row)}
                >
                  <span className="palette__label">{row.label}</span>
                  <span className="palette__category">{row.category}</span>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </Dialog>
  );
}
