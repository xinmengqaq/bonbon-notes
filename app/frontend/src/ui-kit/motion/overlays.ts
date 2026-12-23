import { gsap } from "gsap";
import { allowed, MOTION } from "./base.ts";

/** 弹窗入场：遮罩淡入，内容从略小、偏下弹回中心；居中 transform 与 CSS 对齐。 */
export function animateDialogIn(content: HTMLElement, scrim: HTMLElement | null): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(content);
  if (scrim !== null) {
    gsap.killTweensOf(scrim);
    gsap.fromTo(
      scrim,
      { opacity: 0 },
      {
        opacity: 1,
        duration: MOTION.dialogOverlayIn,
        ease: "power2.out",
        overwrite: true,
        clearProps: "opacity",
      },
    );
  }
  gsap.fromTo(
    content,
    { xPercent: -50, yPercent: -50, y: 18, scale: 0.94, opacity: 0 },
    {
      xPercent: -50,
      yPercent: -50,
      y: 0,
      scale: 1,
      opacity: 1,
      duration: MOTION.dialogIn,
      ease: "back.out(1.45)",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 弹窗退场：轻微缩小下沉后淡出，遮罩同步淡出；减少动态时不动。 */
export function animateDialogOut(content: HTMLElement, scrim: HTMLElement | null): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(content);
  if (scrim !== null) {
    gsap.killTweensOf(scrim);
    gsap.fromTo(
      scrim,
      { opacity: 1 },
      {
        opacity: 0,
        duration: MOTION.dialogOverlayOut,
        ease: "power2.in",
        overwrite: true,
      },
    );
  }
  gsap.fromTo(
    content,
    { xPercent: -50, yPercent: -50, x: 0, y: 0, scale: 1, opacity: 1 },
    {
      xPercent: -50,
      yPercent: -50,
      y: 12,
      scale: 0.95,
      opacity: 0,
      duration: MOTION.dialogOut,
      ease: "power2.in",
      overwrite: true,
    },
  );
}

/** 菜单入场：按展开方向轻微滑入并放大；退场反向淡出。 */
export function animateMenuIn(element: HTMLElement, side: "top" | "right" | "bottom" | "left"): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  const offset =
    side === "bottom"
      ? { y: -4, x: 0 }
      : side === "top"
        ? { y: 4, x: 0 }
        : side === "right"
          ? { x: -4, y: 0 }
          : { x: 4, y: 0 };
  gsap.fromTo(
    element,
    { opacity: 0, scale: 0.96, ...offset },
    {
      opacity: 1,
      scale: 1,
      x: 0,
      y: 0,
      duration: MOTION.menuIn,
      ease: "power3.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

export function animateMenuOut(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { opacity: 1, scale: 1 },
    {
      opacity: 0,
      scale: 0.97,
      duration: MOTION.menuOut,
      ease: "power2.in",
      overwrite: true,
    },
  );
}

/** 图标提示入场：按气泡方向轻微滑入淡入；退场反向淡出。 */
export function animateTooltipIn(
  element: HTMLElement,
  side: "top" | "right" | "bottom" | "left",
): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  const offset =
    side === "bottom"
      ? { y: -3, x: 0 }
      : side === "top"
        ? { y: 3, x: 0 }
        : side === "right"
          ? { x: -3, y: 0 }
          : { x: 3, y: 0 };
  gsap.fromTo(
    element,
    { opacity: 0, scale: 0.97, ...offset },
    {
      opacity: 1,
      scale: 1,
      x: 0,
      y: 0,
      duration: MOTION.tooltipIn,
      ease: "power2.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

export function animateTooltipOut(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.to(element, {
    opacity: 0,
    scale: 0.98,
    duration: MOTION.tooltipOut,
    ease: "power2.in",
    overwrite: true,
  });
}

/** Toast 只在其出现时播入场；同文案合并/计时重置与队列切换不重播。 */
export function animateToastIn(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { xPercent: -50, y: 12, scale: 0.96, opacity: 0 },
    {
      xPercent: -50,
      y: 0,
      scale: 1,
      opacity: 1,
      duration: MOTION.toastIn,
      ease: "power2.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

export function animateToastOut(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.to(element, {
    xPercent: -50,
    y: 8,
    scale: 0.97,
    opacity: 0,
    duration: MOTION.toastOut,
    ease: "power2.in",
    overwrite: true,
  });
}

/** 退场被打断（比如队列里来了新提示）时立刻恢复可见状态。 */
export function settleToast(element: HTMLElement): void {
  gsap.killTweensOf(element);
  gsap.set(element, { clearProps: "opacity,transform" });
}
