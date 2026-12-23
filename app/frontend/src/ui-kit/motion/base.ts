import { gsap } from "gsap";
import { useLayoutEffect, useState } from "react";

export const MOTION = {
  /* 按压反馈 */
  pressIn: 0.09,
  pressOut: 0.34,
  /* 弹窗与遮罩 */
  dialogIn: 0.36,
  dialogOverlayIn: 0.22,
  dialogOut: 0.18,
  dialogOverlayOut: 0.16,
  /* 菜单 */
  menuIn: 0.18,
  menuOut: 0.14,
  /* 图标提示 */
  tooltipIn: 0.16,
  tooltipOut: 0.12,
  /* Toast */
  toastIn: 0.26,
  toastOut: 0.16,
  /* 小点与提示 */
  dotIn: 0.18,
  dotOut: 0.12,
  notice: 0.3,
  cardIn: 0.32,
  emptyIn: 0.24,
  /* 列表行与页签 */
  rowEnter: 0.3,
  rowEnterStagger: 0.03,
  rowsIn: 0.32,
  rowsInStagger: 0.018,
  reorder: 0.42,
  reorderStagger: 0.006,
  /* 高度折叠 */
  fold: 0.22,
  /* 设置弹窗 */
  settingsTab: 0.34,
  settingsTabStagger: 0.055,
  settingsPanel: 0.38,
  panelSwitch: 0.32,
  panelTabPop: 0.42,
  themeCard: 0.46,
  themeMark: 0.38,
  /* 图标一次性旋转 */
  spin: 0.42,
} as const;

/** 退场时保持挂载的时长（毫秒）；与 MOTION 的秒数一一对应。 */
const EXIT_MS = {
  dialog: Math.round(MOTION.dialogOut * 1000),
  menu: Math.round(MOTION.menuOut * 1000),
  tooltip: Math.round(MOTION.tooltipOut * 1000),
  toast: Math.round(MOTION.toastOut * 1000),
  dot: Math.round(MOTION.dotOut * 1000),
} as const;

export type MotionExitKind = keyof typeof EXIT_MS;

export type RowPositions = Map<HTMLElement, number>;

/** 停笔后合并反馈，输入期间不反复触发动效。 */
export const WORD_COUNT_MERGE_MS = 300;

export function allowed(): boolean {
  return (
    typeof window === "undefined" ||
    typeof window.matchMedia !== "function" ||
    !window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/** 退场挂载时长；减少动态时返回 0，调用方立刻卸载。 */
export function motionExitMs(kind: MotionExitKind): number {
  return allowed() ? EXIT_MS[kind] : 0;
}

/**
 * 弹窗/菜单内容节点的动效指令。
 * Radix Portal 的内容节点比 open 晚一帧挂载：节点还没出现时不能当作入场已播，
 * 等节点真正挂载（同一 mounted/exiting 状态）再返回 enter；退场仍只看 exiting。
 */
export function surfaceMotionAction(
  mounted: boolean,
  exiting: boolean,
  hasContent: boolean,
): "idle" | "enter" | "exit" {
  if (!mounted || !hasContent) {
    return "idle";
  }
  return exiting ? "exit" : "enter";
}

/**
 * 弹窗/菜单/Toast/小点的统一 presence：
 * 打开立即挂载，关闭后按对应预设时长保留挂载播放退场；可被再次打开打断。
 */
export function useMotionPresence(
  open: boolean,
  kind: MotionExitKind,
): { mounted: boolean; exiting: boolean } {
  const [visible, setVisible] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      setVisible(true);
      return;
    }
    if (!visible) {
      return;
    }
    const ms = motionExitMs(kind);
    if (ms <= 0) {
      setVisible(false);
      return;
    }
    const timer = window.setTimeout(() => setVisible(false), ms);
    return () => window.clearTimeout(timer);
  }, [open, visible, kind]);
  return { mounted: open || visible, exiting: !open && visible };
}

/** 取消某元素上正在进行的动效并恢复 CSS 初始状态；用于打断和卸载清理。 */
export function cancelMotion(element: HTMLElement): void {
  gsap.killTweensOf(element);
  gsap.set(element, { clearProps: "opacity,transform" });
}
