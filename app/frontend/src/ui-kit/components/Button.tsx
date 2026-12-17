import type { ComponentPropsWithRef } from "react";
import { pressButtonFromPointer } from "../motion.ts";
import "./button.css";

type Variant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ComponentPropsWithRef<"button"> {
  /** 主 / 次 / 文字 / 危险。差异先加 variant；className 只拿来做布局。 */
  variant?: Variant;
}

/** 全项目唯一的基础按钮。 */
export function Button({
  variant = "secondary",
  className,
  ref,
  onPointerDown,
  onPointerUp,
  onPointerLeave,
  onPointerCancel,
  ...rest
}: ButtonProps) {
  const classes = ["btn", `btn--${variant}`, className].filter(Boolean).join(" ");
  return (
    <button
      type="button"
      ref={ref}
      className={classes}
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
    />
  );
}
