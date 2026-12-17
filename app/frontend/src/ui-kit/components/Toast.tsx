import type { Ref } from "react";
import "./toast.css";

export type ToastTone = "default" | "danger";

export interface ToastProps {
  /** 一句提示文字；队列、合并与显示时长由 shell 的 ToastHost 管。 */
  message: string;
  /** 失败结果用危险色；普通一次性结果保持默认。 */
  tone?: ToastTone;
  /** 供 ToastHost 挂 GSAP 进出场动效。 */
  ref?: Ref<HTMLDivElement>;
}

/** 轻提示的纯展示件：不抢焦点、不拦操作，挂载、动效与计时只由 shell 的 ToastHost 负责。 */
export function Toast({ message, tone = "default", ref }: ToastProps) {
  const classes = tone === "danger" ? "toast toast--danger" : "toast";
  return (
    <div ref={ref} className={classes} role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}
