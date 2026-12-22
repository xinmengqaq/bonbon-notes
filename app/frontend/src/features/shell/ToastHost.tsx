import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ToastItem } from "./toast.ts";
import {
  Toast,
  animateToastIn,
  animateToastOut,
  settleToast,
  useMotionPresence,
} from "../../ui-kit/index.ts";
import type { ToastStore } from "./toast.ts";

export interface ToastHostProps {
  store: ToastStore;
}

/**
 * Toast 的唯一宿主：启动页与进库后都挂这一个，由 shell 统一承载提示队列。
 * ToastHost 不放进 .shell 里，避免被外壳的 isolation 形成独立层叠上下文。
 * 同文案合并/计时重置与队列切换只改文字不重播入场；真正出现/消失才有进出场。
 */
export function ToastHost({ store }: ToastHostProps) {
  const item = useSyncExternalStore(store.subscribe, store.get, store.get);
  const visible = item !== null;
  const { mounted, exiting } = useMotionPresence(visible, "toast");
  const lastItem = useRef<ToastItem | null>(null);
  if (item !== null) {
    lastItem.current = item;
  }
  const element = useRef<HTMLDivElement | null>(null);
  const wasShown = useRef(false);
  const wasExiting = useRef(false);

  useLayoutEffect(() => {
    const node = element.current;
    if (!mounted) {
      wasShown.current = false;
      wasExiting.current = false;
      return;
    }
    if (node === null) {
      return;
    }
    if (exiting) {
      wasExiting.current = true;
      animateToastOut(node);
      return;
    }
    if (!wasShown.current) {
      wasShown.current = true;
      wasExiting.current = false;
      animateToastIn(node);
      return;
    }
    if (wasExiting.current) {
      wasExiting.current = false;
      settleToast(node);
    }
  }, [mounted, exiting]);

  const shown = item ?? lastItem.current;
  if (!mounted || shown === null) {
    return null;
  }
  return <Toast ref={element} message={shown.message} tone={shown.tone} />;
}
