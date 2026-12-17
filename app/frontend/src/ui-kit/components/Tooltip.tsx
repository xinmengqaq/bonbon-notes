import * as TooltipPrimitive from "@radix-ui/react-tooltip";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  animateTooltipIn,
  animateTooltipOut,
  cancelMotion,
  surfaceMotionAction,
  useMotionPresence,
} from "../motion.ts";
import "./tooltip.css";

export type TooltipSide = "top" | "right" | "bottom" | "left";

export interface TooltipProps {
  /** 悬停/聚焦时显示的说明。 */
  content: ReactNode;
  /** 被说明的元素；必须能接收 ref 与指针/焦点事件。 */
  children: ReactNode;
  side?: TooltipSide;
  sideOffset?: number;
  /** 为真时收起且不再打开（例如菜单已经展开，避免两个浮层叠在一起）。 */
  disabled?: boolean;
}

/** 指针进入后多久显示提示；键盘聚焦立即显示，不受这个延迟影响。 */
const SHOW_DELAY_MS = 450;
/** 移到一个提示后 150ms 内移到下一个提示不再等延迟，减少连续看图标说明的停顿。 */
const SKIP_DELAY_MS = 150;

/**
 * 统一的悬浮说明：Radix Tooltip 负责定位、悬停/聚焦触发与无障碍关联，
 * 进场/退场走 motion.ts 的集中预设；颜色全部来自 tokens。
 * 点按会立刻收起提示，不挡点击；提示内容不可悬停，避免遮挡相邻控件。
 */
export function Tooltip({
  content,
  children,
  side = "bottom",
  sideOffset = 6,
  disabled = false,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const dismissedRef = useRef(false);
  const visible = open && !disabled && !dismissedRef.current;
  const { mounted, exiting } = useMotionPresence(visible, "tooltip");
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [contentNode, setContentNode] = useState<HTMLDivElement | null>(null);
  const attachContent = useCallback((node: HTMLDivElement | null) => {
    contentRef.current = node;
    // Radix Portal 下一帧才挂载内容；节点状态作为入场触发信号，重渲染不重播。
    setContentNode(node);
  }, []);

  function dismiss(): void {
    dismissedRef.current = true;
    setOpen(false);
  }

  function resetDismiss(): void {
    dismissedRef.current = false;
  }

  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  useLayoutEffect(() => {
    const action = surfaceMotionAction(mounted, exiting, contentNode !== null);
    if (contentNode === null || action === "idle") {
      return;
    }
    const node = contentNode;
    node.inert = exiting;
    if (action === "exit") {
      animateTooltipOut(node);
    } else {
      animateTooltipIn(node, side);
    }
    return () => {
      cancelMotion(node);
    };
  }, [contentNode, mounted, exiting, side]);

  return (
    <TooltipPrimitive.Provider delayDuration={SHOW_DELAY_MS} skipDelayDuration={SKIP_DELAY_MS}>
      <TooltipPrimitive.Root
        open={visible}
        disableHoverableContent
        onOpenChange={(next) => {
          if (next && dismissedRef.current) {
            return;
          }
          setOpen(!disabled && next);
        }}
      >
        <TooltipPrimitive.Trigger
          asChild
          // 点击后焦点留在触发按钮上，Radix 会因 focus 常驻提示；点按先收起，移开或失焦后再允许下一次悬停显示。
          // 只让键盘 focus-visible 触发聚焦提示；弹窗自动聚焦、点按后残留焦点不算悬停意图。
          onFocus={(event) => {
            if (!event.currentTarget.matches(":focus-visible")) {
              event.preventDefault();
            }
          }}
          onPointerDownCapture={dismiss}
          onClickCapture={dismiss}
          onPointerLeave={resetDismiss}
          onBlur={resetDismiss}
        >
          {children}
        </TooltipPrimitive.Trigger>
        {mounted ? (
          <TooltipPrimitive.Portal forceMount>
            <TooltipPrimitive.Content
              ref={attachContent}
              forceMount
              className="tooltip"
              side={side}
              sideOffset={sideOffset}
              collisionPadding={6}
              data-exiting={exiting ? "true" : undefined}
              inert={exiting || undefined}
            >
              {content}
            </TooltipPrimitive.Content>
          </TooltipPrimitive.Portal>
        ) : null}
      </TooltipPrimitive.Root>
    </TooltipPrimitive.Provider>
  );
}
