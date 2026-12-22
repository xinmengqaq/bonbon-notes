import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { animateNotice } from "../motion.ts";
import "./inline-notice.css";

export type InlineNoticeTone = "neutral" | "danger" | "warn" | "ok" | "info";

export interface InlineNoticeProps {
  children: ReactNode;
  /** 默认 danger；非危险状态用 neutral / ok / info / warn。 */
  tone?: InlineNoticeTone;
  /** 默认危险用 alert，其余用 status；需要读屏等待时再显式传。 */
  role?: "alert" | "status";
  /** 出现或文案变化时播放一次短促入场；减少动态时跳过。 */
  animate?: boolean;
  /** 只做布局（外面留白、对齐），不改颜色和字号。 */
  className?: string;
}

/**
 * 常驻的行内 / 页面状态文字：字段错误、设置内状态、启动失败统一走这里。
 * 需要用户决定的事不归 InlineNotice，用 ConfirmDialog；会自己消失的一次性结果用 Toast。
 */
export function InlineNotice({
  children,
  tone = "danger",
  role,
  animate = false,
  className,
}: InlineNoticeProps) {
  const element = useRef<HTMLParagraphElement | null>(null);
  useLayoutEffect(() => {
    if (animate && element.current !== null) {
      animateNotice(element.current);
    }
  }, [animate, children, tone]);
  const classes = ["notice", `notice--${tone}`, className].filter(Boolean).join(" ");
  return (
    <p
      ref={element}
      className={classes}
      role={role ?? (tone === "danger" ? "alert" : "status")}
    >
      {children}
    </p>
  );
}
