import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  RefObject,
} from "react";
import {
  DEFAULT_EDITOR_WIDTH,
  EDITOR_WIDTH_STEP,
  MAX_EDITOR_WIDTH,
  MIN_EDITOR_WIDTH,
  clampEditorWidth,
  editorWidthFromDrag,
} from "../../shared/editorWidth.ts";

interface EditorWidthHandleProps {
  /** 已确认的纸面宽度偏好。 */
  width: number;
  /** 松手或键盘调整后提交新宽度。 */
  onCommit: (width: number) => void;
  paperRef: RefObject<HTMLElement | null>;
  containerRef: RefObject<HTMLElement | null>;
}

interface DragState {
  pointerId: number;
  startX: number;
  startWidth: number;
  current: number;
}

function availableWidthOf(container: HTMLElement | null): number {
  if (container === null) {
    return MAX_EDITOR_WIDTH;
  }
  const style = getComputedStyle(container);
  const horizontal = (Number.parseFloat(style.paddingLeft) || 0) +
    (Number.parseFloat(style.paddingRight) || 0);
  return container.clientWidth - horizontal;
}

/**
 * 纸面右缘的宽度握柄：居中对称拖动，松手提交一次；双击/Home 恢复默认；
 * 拖动时直接改纸面 --paper-width 做预览，不逐帧刷 React 或写盘。
 */
export function EditorWidthHandle({
  width,
  onCommit,
  paperRef,
  containerRef,
}: EditorWidthHandleProps) {
  const handleRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const widthRef = useRef(width);
  widthRef.current = width;
  const [dragging, setDragging] = useState(false);

  const preview = useCallback((next: number) => {
    containerRef.current?.style.setProperty("--paper-width", `${next}px`);
    handleRef.current?.setAttribute("aria-valuenow", String(next));
  }, [containerRef]);

  const previewConfirmed = useCallback(() => {
    containerRef.current?.style.setProperty("--paper-width", `${widthRef.current}px`);
    handleRef.current?.setAttribute("aria-valuenow", String(widthRef.current));
  }, [containerRef]);

  const endDrag = useCallback((commit: boolean) => {
    const drag = dragRef.current;
    if (drag === null) {
      return;
    }
    dragRef.current = null;
    setDragging(false);
    if (containerRef.current !== null) {
      delete containerRef.current.dataset.resizing;
    }
    const handle = handleRef.current;
    if (handle?.hasPointerCapture(drag.pointerId)) {
      handle.releasePointerCapture(drag.pointerId);
    }
    if (commit && drag.current !== drag.startWidth) {
      onCommit(drag.current);
      return;
    }
    previewConfirmed();
  }, [containerRef, onCommit, previewConfirmed]);

  useEffect(() => {
    if (!dragging) {
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      endDrag(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [dragging, endDrag]);

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0 || dragRef.current !== null) {
      return;
    }
    const paper = paperRef.current;
    if (paper === null) {
      return;
    }
    event.preventDefault();
    const startWidth = Math.round(paper.getBoundingClientRect().width);
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth,
      current: startWidth,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
    if (containerRef.current !== null) {
      containerRef.current.dataset.resizing = "true";
    }
    setDragging(true);
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) {
      return;
    }
    const next = editorWidthFromDrag(
      drag.startWidth,
      event.clientX - drag.startX,
      availableWidthOf(containerRef.current),
    );
    if (next === drag.current) {
      return;
    }
    drag.current = next;
    preview(next);
  }

  function onPointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (dragRef.current?.pointerId === event.pointerId) {
      endDrag(true);
    }
  }

  function onPointerCancel(event: ReactPointerEvent<HTMLDivElement>): void {
    if (dragRef.current?.pointerId === event.pointerId) {
      endDrag(false);
    }
  }

  function resetWidth(): void {
    if (widthRef.current !== DEFAULT_EDITOR_WIDTH) {
      onCommit(DEFAULT_EDITOR_WIDTH);
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.key === "ArrowRight" ? EDITOR_WIDTH_STEP : -EDITOR_WIDTH_STEP;
      const rendered = paperRef.current === null
        ? widthRef.current
        : Math.round(paperRef.current.getBoundingClientRect().width);
      const next = clampEditorWidth(rendered + step, availableWidthOf(containerRef.current));
      if (next !== rendered) {
        onCommit(next);
      }
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      resetWidth();
    }
  }

  return (
    <div
      ref={handleRef}
      className="paper__width-handle"
      role="separator"
      aria-orientation="vertical"
      aria-label="调整编辑器宽度"
      aria-valuemin={MIN_EDITOR_WIDTH}
      aria-valuemax={MAX_EDITOR_WIDTH}
      aria-valuenow={width}
      data-dragging={dragging ? "true" : undefined}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={(event) => {
        if (dragRef.current?.pointerId === event.pointerId) {
          endDrag(false);
        }
      }}
      onDoubleClick={resetWidth}
      onKeyDown={onKeyDown}
    />
  );
}
