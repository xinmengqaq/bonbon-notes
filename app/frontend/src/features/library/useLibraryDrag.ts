import { useCallback, useEffect, useRef, useState } from "react";
import type { DragEvent as ReactDragEvent } from "react";
import {
  LIBRARY_DRAG_MIME, autoScrollVelocity, cancelDragSession, claimDragDrop,
  createDragAutoScroller, createDragHoverExpander, createDragSession, dragDropReason,
  dragStartPlan, dropDestinationOf,
} from "./drag.ts";
import type { DragAutoScroller, DragHoverExpander, DragSession } from "./drag.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";
import type { TransferOp } from "./transfer.ts";
import type { LibraryProps } from "./Library.tsx";
import type { LibraryRows } from "./useLibraryRows.ts";

interface DragHover {
  dest: string;
  op: TransferOp;
}

export function useLibraryDrag(props: LibraryProps, rows: LibraryRows, captureLayout: () => void) {
  const {
    collapsed, busy = false, visible = true, tree, selection, allRows, onToggleFolder, onDropTransfer,
  } = props;
  const { ready, visibleItemsRef, body } = rows;
  const [dragHover, setDragHover] = useState<DragHover | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const dragSessionRef = useRef<DragSession | null>(null);
  const dragIdRef = useRef(0);
  const hoverExpanderRef = useRef<DragHoverExpander | null>(null);
  const scrollerRef = useRef<DragAutoScroller | null>(null);
  const collapsedRef = useRef(collapsed);
  collapsedRef.current = collapsed;

  const disposeDrag = useCallback(() => {
    cancelDragSession(dragSessionRef.current);
    dragSessionRef.current = null;
    hoverExpanderRef.current?.dispose();
    hoverExpanderRef.current = null;
    scrollerRef.current?.stop();
    scrollerRef.current = null;
  }, []);
  const finishDrag = useCallback(() => {
    disposeDrag();
    setDragHover(null);
    setDragActive(false);
  }, [disposeDrag]);

  // 忙碌、换库、切到筛选或切走侧栏时取消进行中的拖拽，清理悬停展开与自动滚动。
  useEffect(() => {
    if (busy || !ready || !visible || !tree) {
      finishDrag();
    }
  }, [busy, ready, visible, tree, finishDrag]);

  useEffect(() => {
    finishDrag();
  }, [selection, finishDrag]);

  useEffect(
    () => () => {
      disposeDrag();
    },
    [disposeDrag],
  );

  // 拖拽中按 Esc 取消拖拽并清反馈（取消不是错误）；捕获阶段先拦下，避免触发目录 Esc 动作。
  useEffect(() => {
    if (!dragActive) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) {
        return;
      }
      event.stopImmediatePropagation();
      cancelDragSession(dragSessionRef.current);
      finishDrag();
    };
    const onDragEnd = (): void => {
      finishDrag();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("dragend", onDragEnd);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("dragend", onDragEnd);
    };
  }, [dragActive, finishDrag]);

  /** 拖拽投放命中的目录：文件夹自身、笔记所在目录或列表末尾根目录投放区。 */
  function dropDestFromTarget(target: EventTarget | null): string | null {
    if (!(target instanceof Element)) {
      return null;
    }
    const row = target.closest<HTMLElement>(".folder-row, .note-row, .library__root-drop");
    if (row === null) {
      return null;
    }
    if (row.classList.contains("library__root-drop")) {
      return "";
    }
    if (row.classList.contains("folder-row")) {
      const path = row.dataset.folderPath;
      return path === undefined ? null : dropDestinationOf("folder", path);
    }
    const path = row.dataset.noteKey;
    return path === undefined ? null : dropDestinationOf("note", path);
  }

  function handleBodyDragStart(event: ReactDragEvent<HTMLDivElement>): void {
    if (!ready || busy || !tree || event.dataTransfer === null) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) {
      return;
    }
    // 箭头、更多按钮、输入框与封面图片都不作为拖拽起点；只从行主按钮开始。
    if (
      target.closest(
        "img, input, textarea, select, [contenteditable='true'], [contenteditable=''], .folder-row__toggle, .note-row__more",
      ) !== null
    ) {
      return;
    }
    const primary = target.closest<HTMLElement>(".folder-row__button, .note");
    if (primary === null) {
      return;
    }
    let item: SelectionItem | null = null;
    const folderRow = primary.closest<HTMLElement>(".folder-row");
    if (folderRow !== null) {
      const path = folderRow.dataset.folderPath;
      if (path !== undefined) {
        item = folderSelectionItem(path);
      }
    } else {
      const noteRow = primary.closest<HTMLElement>(".note-row");
      const path = noteRow?.dataset.noteKey;
      if (path !== undefined) {
        const row = allRows.find((entry) => entry.path === path);
        if (row !== undefined) {
          item = noteSelectionItem(row);
        }
      }
    }
    if (item === null) {
      return;
    }
    if (dragSessionRef.current !== null) {
      disposeDrag();
    }
    const plan = dragStartPlan(selection.get(), item);
    if (plan.items.length === 0) {
      return;
    }
    if (plan.selectRow) {
      selection.click(item, visibleItemsRef.current);
    }
    dragIdRef.current += 1;
    dragSessionRef.current = createDragSession(dragIdRef.current, plan.items);
    event.dataTransfer.effectAllowed = "copyMove";
    try {
      event.dataTransfer.setData(LIBRARY_DRAG_MIME, JSON.stringify(plan.items));
    } catch {
      // 某些环境限制自定义类型写入；拖拽仍按内存会话继续，不阻断。
    }
    hoverExpanderRef.current?.dispose();
    hoverExpanderRef.current = createDragHoverExpander((path) => {
      if (collapsedRef.current.has(path)) {
        captureLayout();
        onToggleFolder(path);
      }
    });
    scrollerRef.current?.stop();
    scrollerRef.current = createDragAutoScroller((dy) => {
      const container = body.current;
      if (container !== null) {
        container.scrollTop += dy;
      }
    });
    setDragHover(null);
    setDragActive(true);
  }

  function handleBodyDragOver(event: ReactDragEvent<HTMLDivElement>): void {
    const session = dragSessionRef.current;
    if (session === null || session.submitted || session.cancelled) {
      return;
    }
    const container = body.current;
    if (container !== null) {
      const rect = container.getBoundingClientRect();
      const scrollable = container.scrollHeight > container.clientHeight + 1;
      scrollerRef.current?.setVelocity(
        scrollable ? autoScrollVelocity(event.clientY, rect.top, rect.bottom) : 0,
      );
    }
    const dest = dropDestFromTarget(event.target);
    const op: TransferOp = event.ctrlKey ? "copy" : "move";
    if (dest === null || dragDropReason(session.items, dest, op) !== null) {
      hoverExpanderRef.current?.cancel();
      setDragHover(null);
      // 禁止目标也要拦住默认行为，否则经过同目录/自身行后浏览器不再派发后续 dragover/drop。
      event.preventDefault();
      if (event.dataTransfer !== null) {
        event.dataTransfer.dropEffect = "none";
      }
      return;
    }
    event.preventDefault();
    if (event.dataTransfer !== null) {
      event.dataTransfer.dropEffect = op === "copy" ? "copy" : "move";
    }
    if (collapsedRef.current.has(dest)) {
      hoverExpanderRef.current?.hover(dest);
    } else {
      hoverExpanderRef.current?.cancel();
    }
    setDragHover((current) =>
      current !== null && current.dest === dest && current.op === op
        ? current
        : { dest, op },
    );
  }

  function handleBodyDragLeave(event: ReactDragEvent<HTMLDivElement>): void {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) {
      return;
    }
    hoverExpanderRef.current?.cancel();
    scrollerRef.current?.stop();
    setDragHover(null);
  }

  function handleBodyDrop(event: ReactDragEvent<HTMLDivElement>): void {
    const session = dragSessionRef.current;
    if (session === null) {
      return;
    }
    const dest = dropDestFromTarget(event.target);
    const op: TransferOp = event.ctrlKey ? "copy" : "move";
    if (dest === null || dragDropReason(session.items, dest, op) !== null) {
      event.preventDefault();
      finishDrag();
      return;
    }
    event.preventDefault();
    const claimed = claimDragDrop(session);
    const items = claimed === null ? null : [...claimed.items];
    finishDrag();
    if (items !== null) {
      onDropTransfer?.(op, dest, items);
    }
  }

  return {
    dragHover, finishDrag, handleBodyDragStart, handleBodyDragOver, handleBodyDragLeave, handleBodyDrop,
  };
}
