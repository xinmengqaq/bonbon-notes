import type { ComponentPropsWithRef, ReactNode } from "react";
import { pressButtonFromPointer } from "../motion.ts";
import { Tooltip } from "./Tooltip.tsx";
import "./icon-button.css";

export interface IconButtonProps extends ComponentPropsWithRef<"button"> {
  /** 图标按钮没有文字，读屏和悬停都靠这一句。 */
  label: string;
  /** 悬停/聚焦说明；默认就是 label，传 false 关闭提示。 */
  tooltip?: string | false;
  children: ReactNode;
}

/** 全项目唯一的基础图标按钮；颜色与圆角从主题来，尺寸由使用处的布局定。 */
export function IconButton({
  label,
  tooltip,
  className,
  children,
  ref,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  ...rest
}: IconButtonProps) {
  const classes = ["icon-btn", className].filter(Boolean).join(" ");
  const button = (
    <button
      type="button"
      ref={ref}
      className={classes}
      aria-label={label}
      {...rest}
      onPointerDown={(event) => {
        pressButtonFromPointer(event.currentTarget, event.button, true);
        onPointerDown?.(event);
      }}
      onPointerUp={(event) => {
        pressButtonFromPointer(event.currentTarget, event.button, false);
        onPointerUp?.(event);
      }}
      onPointerLeave={(event) => {
        pressButtonFromPointer(event.currentTarget, event.button, false);
        onPointerLeave?.(event);
      }}
      onPointerCancel={(event) => {
        pressButtonFromPointer(event.currentTarget, event.button, false);
        onPointerCancel?.(event);
      }}
    >
      {children}
    </button>
  );

  if (tooltip === false) {
    return button;
  }
  // 触发菜单打开时 Radix 会把 aria-expanded / data-state 交给图标按钮；此时收起提示，避免两个浮层叠加。
  const popupOpen =
    rest["aria-expanded"] === true ||
    (rest as { "data-state"?: unknown })["data-state"] === "open";
  return (
    <Tooltip content={tooltip ?? label} disabled={popupOpen}>
      {button}
    </Tooltip>
  );
}
