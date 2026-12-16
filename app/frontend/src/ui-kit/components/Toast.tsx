import { useEffect } from "react";
import "./toast.css";

export interface ToastProps {
  /** null 时不渲染；连续提示由调用方换文案。 */
  message: string | null;
  onDismiss: () => void;
  timeoutMs?: number;
}

/** 轻提示：只显示一句话，定时收起，不抢焦点也不拦操作。 */
export function Toast({ message, onDismiss, timeoutMs = 3600 }: ToastProps) {
  useEffect(() => {
    if (message === null) {
      return;
    }
    const timer = window.setTimeout(onDismiss, timeoutMs);
    return () => window.clearTimeout(timer);
  }, [message, onDismiss, timeoutMs]);

  if (message === null) {
    return null;
  }
  return (
    <div className="toast" role="status" aria-live="polite">
      {message}
    </div>
  );
}
