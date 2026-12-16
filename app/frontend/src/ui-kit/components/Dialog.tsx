import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useCallback, useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Icon } from "../icons.ts";
import { animateDialogIn, animateDialogOut } from "../motion.ts";
import { IconButton } from "./IconButton.tsx";
import "./dialog.css";

export interface DialogProps {
  open: boolean;
  title: string;
  /** Esc、点遮罩等收起请求都走这里；是否真的收起由 open 决定。 */
  onOpenChange: (open: boolean) => void;
  /** 宽度变体：wide 给设置这类左右分栏弹窗；只影响布局，不改视觉语言。 */
  size?: "default" | "wide";
  /** 右上角关闭按钮；不传时保持只有标题与内容。 */
  showClose?: boolean;
  /** 入场/收起动效；默认不动，设置弹窗打开。减少动态时由 motion 跳过。 */
  animated?: boolean;
  children: ReactNode;
}

/** 通用弹窗：只有标题与内容，按钮和字段由内容自己排。 */
export function Dialog({
  open,
  title,
  onOpenChange,
  size = "default",
  showClose = false,
  animated = false,
  children,
}: DialogProps) {
  const content = useRef<HTMLDivElement | null>(null);
  const overlay = useRef<HTMLDivElement | null>(null);
  const closing = useRef(false);
  const openRef = useRef(open);
  const animatedRef = useRef(animated);
  openRef.current = open;
  animatedRef.current = animated;
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    content.current = node;
    // Radix Portal 在布局阶段才挂载子内容；在节点挂上这一刻播入场，避免错过或闪一帧。
    if (node !== null && openRef.current && animatedRef.current) {
      closing.current = false;
      animateDialogIn(node, overlay.current);
    }
  }, []);
  const attachOverlay = useCallback((node: HTMLDivElement | null) => {
    overlay.current = node;
  }, []);

  useEffect(() => {
    if (!open) {
      return;
    }
    // 从下拉菜单打开时，Radix 收起菜单后会把焦点还给触发按钮；
    // 等这一步过去再把焦点拉回弹窗内，否则键盘会落在背后的目录上。
    const timer = window.setTimeout(() => {
      const current = document.activeElement;
      if (content.current !== null && !content.current.contains(current)) {
        content.current.querySelector<HTMLElement>("input, button, [tabindex]")?.focus();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  if (!open) {
    return null;
  }

  function handleOpenChange(next: boolean): void {
    if (next) {
      onOpenChange(true);
      return;
    }
    if (!animated) {
      onOpenChange(false);
      return;
    }
    if (closing.current) {
      return;
    }
    const element = content.current;
    if (element === null) {
      onOpenChange(false);
      return;
    }
    closing.current = true;
    void animateDialogOut(element, overlay.current).then(() => {
      closing.current = false;
      onOpenChange(false);
    });
  }

  const classes = size === "wide" ? "dialog dialog--wide" : "dialog";

  return (
    <DialogPrimitive.Root open onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay ref={attachOverlay} className="dialog__scrim" />
        <DialogPrimitive.Content
          ref={attachContent}
          className={classes}
          aria-describedby={undefined}
        >
          <DialogPrimitive.Title className="dialog__title">{title}</DialogPrimitive.Title>
          {showClose ? (
            <IconButton
              className="dialog__close"
              label="关闭"
              onClick={() => handleOpenChange(false)}
            >
              <Icon name="close" size={14} strokeWidth={2} />
            </IconButton>
          ) : null}
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
