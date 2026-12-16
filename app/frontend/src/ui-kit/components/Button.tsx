import type { ButtonHTMLAttributes } from "react";
import { pressButton } from "../motion.ts";
import "./button.css";

type Variant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 主 / 次 / 文字 / 危险。差异先加 variant；className 只拿来做布局。 */
  variant?: Variant;
}

/** 全项目唯一的基础按钮。 */
export function Button({
  variant = "secondary",
  className,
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
      className={classes}
      {...rest}
      onPointerDown={(event) => {
        pressButton(event.currentTarget, true);
        onPointerDown?.(event);
      }}
      onPointerUp={(event) => {
        pressButton(event.currentTarget, false);
        onPointerUp?.(event);
      }}
      onPointerLeave={(event) => {
        pressButton(event.currentTarget, false);
        onPointerLeave?.(event);
      }}
      onPointerCancel={(event) => {
        pressButton(event.currentTarget, false);
        onPointerCancel?.(event);
      }}
    />
  );
}
