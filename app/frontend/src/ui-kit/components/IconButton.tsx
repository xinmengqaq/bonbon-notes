import type { ButtonHTMLAttributes, ReactNode } from "react";
import "./icon-button.css";

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** 图标按钮没有文字，读屏和悬停都靠这一句。 */
  label: string;
  children: ReactNode;
}

/** 全项目唯一的基础图标按钮；颜色与圆角从主题来，尺寸由使用处的布局定。 */
export function IconButton({ label, className, children, ...rest }: IconButtonProps) {
  const classes = ["icon-btn", className].filter(Boolean).join(" ");
  return (
    <button type="button" className={classes} aria-label={label} title={label} {...rest}>
      {children}
    </button>
  );
}
