import * as DialogPrimitive from "@radix-ui/react-dialog";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Icon } from "../icons.ts";
import {
  animateDialogIn,
  animateDialogOut,
  cancelMotion,
  surfaceMotionAction,
  useMotionPresence,
} from "../motion.ts";
import { IconButton } from "./IconButton.tsx";
import "./dialog.css";

export interface DialogProps {
  open: boolean;
  title: string;
  /** Esc、点遮罩等收起请求都走这里；是否真的收起由 open 决定。 */
  onOpenChange: (open: boolean) => void;
  /** 宽度变体：wide 给设置这类左右分栏弹窗，palette 给命令面板；只影响布局，不改视觉语言。 */
  size?: "default" | "wide" | "palette";
  /** 标题只给读屏，不占视觉位置（命令面板这种单一输入框为主体的浮层）。 */
  titleHidden?: boolean;
  /** 右上角关闭按钮；不传时保持只有标题与内容。 */
  showClose?: boolean;
  children: ReactNode;
}

interface DialogView {
  title: string;
  showClose: boolean;
  titleHidden: boolean;
  size: "default" | "wide" | "palette";
  children: ReactNode;
}

/** 通用弹窗：只有标题与内容，按钮和字段由内容自己排。统一入场/退场，动作不等待退场。 */
export function Dialog({
  open,
  title,
  onOpenChange,
  size = "default",
  titleHidden = false,
  showClose = false,
  children,
}: DialogProps) {
  const content = useRef<HTMLDivElement | null>(null);
  const overlay = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const snapshot = useRef<DialogView | null>(null);
  const { mounted, exiting } = useMotionPresence(open, "dialog");
  // Radix Portal 在下一帧才挂载内容；用节点状态做触发信号，节点出现后入场只播一次。
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    content.current = node;
    setContentNode(node);
  }, []);
  if (open) {
    // 退场期间父状态可能已经清空，保留打开时的最后一帧内容，避免退出时闪空。
    snapshot.current = { title, showClose, titleHidden, size, children };
  }
  const view = open ? { title, showClose, titleHidden, size, children } : snapshot.current;

  useLayoutEffect(() => {
    const action = surfaceMotionAction(mounted, exiting, contentNode !== null);
    if (contentNode === null || action === "idle") {
      return;
    }
    const node = contentNode;
    const scrim = overlay.current;
    node.inert = exiting;
    if (action === "exit") {
      animateDialogOut(node, scrim);
    } else {
      animateDialogIn(node, scrim);
    }
    return () => {
      cancelMotion(node);
      if (scrim !== null) {
        cancelMotion(scrim);
      }
    };
  }, [contentNode, mounted, exiting]);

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

  if (!mounted || view === null) {
    return null;
  }

  function handleOpenChange(next: boolean): void {
    if (next) {
      onOpenChange(true);
      return;
    }
    // 关闭动作立即交给持有者；退场由 presence 独立播完，不阻塞取消/Esc/提交。
    if (open) {
      onOpenChange(false);
    }
  }

  const classes =
    view.size === "wide"
      ? "dialog dialog--wide"
      : view.size === "palette"
        ? "dialog dialog--palette"
        : "dialog";

  return (
    <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
      <DialogPrimitive.Portal forceMount>
        <DialogPrimitive.Overlay
          ref={overlay}
          forceMount
          className="dialog__scrim"
          data-exiting={exiting ? "true" : undefined}
        />
        <DialogPrimitive.Content
          ref={attachContent}
          forceMount
          className={classes}
          aria-describedby={undefined}
          data-exiting={exiting ? "true" : undefined}
          inert={exiting || undefined}
        >
          <DialogPrimitive.Title
            className={view.titleHidden ? "dialog__title dialog__title--hidden" : "dialog__title"}
          >
            {view.title}
          </DialogPrimitive.Title>
          {view.showClose ? (
            <IconButton
              className="dialog__close"
              label="关闭"
              onClick={() => handleOpenChange(false)}
            >
              <Icon name="close" size={14} strokeWidth={2} />
            </IconButton>
          ) : null}
          {view.children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
