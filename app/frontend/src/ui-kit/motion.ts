import { gsap } from "gsap";

/*
 * 动效参数只在这里。features/ 不 import gsap，只调下面这几个函数。
 * 系统开了「减少动态」时全部跳过：不播放，也不留下半截的 opacity / transform。
 */

function allowed(): boolean {
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 列表行依次浮入；换了一批行就在容器上调用一次。 */
export function staggerRows(container: HTMLElement, selector = "[data-row]"): void {
  if (!allowed()) {
    return;
  }
  const rows = container.querySelectorAll(selector);
  if (rows.length === 0) {
    return;
  }
  gsap.from(rows, {
    opacity: 0,
    y: 6,
    duration: 0.32,
    ease: "power2.out",
    stagger: 0.018,
    overwrite: true,
    clearProps: "opacity,transform",
  });
}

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
      { opacity: 1, duration: 0.24, ease: "power2.out", overwrite: true, clearProps: "opacity" },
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
      duration: 0.4,
      ease: "back.out(1.45)",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 弹窗关闭：轻微缩小下沉后淡出；减少动态时直接完成。 */
export function animateDialogOut(content: HTMLElement, scrim: HTMLElement | null): Promise<void> {
  if (!allowed()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    gsap.killTweensOf(content);
    if (scrim !== null) {
      gsap.killTweensOf(scrim);
    }
    const timeline = gsap.timeline({ onComplete: () => resolve() });
    if (scrim !== null) {
      timeline.to(scrim, { opacity: 0, duration: 0.18, ease: "power2.in" }, 0);
    }
    timeline.fromTo(
      content,
      { xPercent: -50, yPercent: -50, x: 0, y: 0, scale: 1, opacity: 1 },
      {
        xPercent: -50,
        yPercent: -50,
        y: 12,
        scale: 0.95,
        opacity: 0,
        duration: 0.2,
        ease: "power2.in",
      },
      0,
    );
  });
}

/** 设置弹窗内容入场：左栏选项依次落位，右侧面板轻微缩放上浮。 */
export function animateSettingsEnter(tabs: HTMLElement[], panel: HTMLElement | null): void {
  if (!allowed()) {
    return;
  }
  if (tabs.length > 0) {
    gsap.fromTo(
      tabs,
      { opacity: 0, x: -8 },
      {
        opacity: 1,
        x: 0,
        duration: 0.34,
        ease: "back.out(1.8)",
        stagger: 0.055,
        delay: 0.06,
        overwrite: true,
        clearProps: "opacity,transform",
      },
    );
  }
  if (panel !== null) {
    gsap.fromTo(
      panel,
      { opacity: 0, y: 12, scale: 0.985 },
      {
        opacity: 1,
        y: 0,
        scale: 1,
        duration: 0.38,
        ease: "power3.out",
        delay: 0.04,
        overwrite: true,
        clearProps: "opacity,transform",
      },
    );
  }
}

/** 左侧选项切换：新选中的选项轻弹，右侧内容滑动淡入。 */
export function animatePanelSwitch(panel: HTMLElement, activeTab: HTMLElement | null): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(panel);
  gsap.fromTo(
    panel,
    { opacity: 0, y: 10, scale: 0.99 },
    {
      opacity: 1,
      y: 0,
      scale: 1,
      duration: 0.32,
      ease: "power3.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
  if (activeTab !== null) {
    gsap.killTweensOf(activeTab);
    gsap.fromTo(
      activeTab,
      { scale: 0.94 },
      {
        scale: 1,
        duration: 0.42,
        ease: "back.out(2.4)",
        overwrite: true,
        clearProps: "transform",
      },
    );
  }
}

/** 主题卡片选中反馈：卡片轻弹回正，右上角选中标记弹入。 */
export function animateThemeCard(card: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(card);
  gsap.fromTo(
    card,
    { scale: 0.965 },
    {
      scale: 1,
      duration: 0.46,
      ease: "elastic.out(1, 0.55)",
      overwrite: true,
      clearProps: "transform",
    },
  );
  const mark = card.querySelector<HTMLElement>(".theme-card__mark");
  if (mark !== null) {
    gsap.killTweensOf(mark);
    gsap.fromTo(
      mark,
      { scale: 0.3, opacity: 0.4 },
      {
        scale: 1,
        opacity: 1,
        duration: 0.38,
        ease: "back.out(2.6)",
        delay: 0.04,
        overwrite: true,
        clearProps: "opacity,transform",
      },
    );
  }
}

/** 提示、状态或操作区出现/变化时的小弹入；不改变布局。 */
export function animateNotice(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { opacity: 0, y: -5, scale: 0.985 },
    {
      opacity: 1,
      y: 0,
      scale: 1,
      duration: 0.3,
      ease: "back.out(1.8)",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 按钮按压反馈：按下轻缩，松开带一点回弹。 */
export function pressButton(element: HTMLElement, pressed: boolean): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  if (pressed) {
    gsap.to(element, {
      scale: 0.955,
      duration: 0.1,
      ease: "power2.out",
      overwrite: true,
    });
    return;
  }
  gsap.to(element, {
    scale: 1,
    duration: 0.36,
    ease: "elastic.out(1, 0.55)",
    overwrite: true,
    clearProps: "transform",
  });
}
