/*
 * 全项目动效的唯一出口。
 * - 预设时长、缓动与 GSAP 参数全部在 MOTION 里；与 motion.css 的变量同一档位。
 * - 入场/退场、位移、缩放、重排、高度折叠走这里的预设函数。
 * - hover/focus/颜色/透明度等 CSS 过渡只引用 motion.css 导出的变量，功能模块不写魔法数字。
 * - 系统开了「减少动态」时全部跳过：不播放，也不留下半截的 opacity / transform。
 * - 第三方 md-blockkit 自带动效不归这里管。
 */
import { gsap } from "gsap";
import { useLayoutEffect, useState } from "react";

const MOTION = {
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

function allowed(): boolean {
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

const pressed = new WeakSet<HTMLElement>();

/** 按钮按压反馈：按下轻缩，松开带一点回弹；多次按下/离开不会重复播。 */
export function pressButton(element: HTMLElement, down: boolean): void {
  if (!allowed()) {
    return;
  }
  if (down) {
    if (pressed.has(element)) {
      return;
    }
    pressed.add(element);
    gsap.killTweensOf(element);
    gsap.to(element, {
      scale: 0.94,
      duration: MOTION.pressIn,
      ease: "power2.out",
      overwrite: true,
    });
    return;
  }
  if (!pressed.has(element)) {
    return;
  }
  pressed.delete(element);
  gsap.killTweensOf(element);
  gsap.to(element, {
    scale: 1,
    duration: MOTION.pressOut,
    ease: "elastic.out(1, 0.55)",
    overwrite: true,
    clearProps: "transform",
  });
}

/** 指针触发的按压反馈：禁用与右键/中键不触发，键盘不经过这里。 */
export function pressButtonFromPointer(
  element: HTMLButtonElement,
  button: number,
  down: boolean,
): void {
  if (element.disabled) {
    return;
  }
  if (down && button !== 0) {
    return;
  }
  pressButton(element, down);
}

/** 初始目录列表行依次浮入。 */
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
    duration: MOTION.rowsIn,
    ease: "power2.out",
    stagger: MOTION.rowsInStagger,
    overwrite: true,
    clearProps: "opacity,transform",
  });
}

/** 新出现的列表行轻量入场（新建、复制、外部新增）；删除与筛选不播。 */
export function animateRowsEnter(rows: Iterable<HTMLElement>): void {
  if (!allowed()) {
    return;
  }
  const elements = [...rows];
  if (elements.length === 0) {
    return;
  }
  gsap.killTweensOf(elements);
  gsap.fromTo(
    elements,
    { opacity: 0, y: -6 },
    {
      opacity: 1,
      y: 0,
      duration: MOTION.rowEnter,
      ease: "power2.out",
      stagger: MOTION.rowEnterStagger,
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 新出现的页签轻量入场。 */
export function animateTabsEnter(tabs: Iterable<HTMLElement>): void {
  if (!allowed()) {
    return;
  }
  const elements = [...tabs];
  if (elements.length === 0) {
    return;
  }
  gsap.killTweensOf(elements);
  gsap.fromTo(
    elements,
    { opacity: 0, y: 4, scale: 0.97 },
    {
      opacity: 1,
      y: 0,
      scale: 1,
      duration: MOTION.rowEnter,
      ease: "power2.out",
      stagger: MOTION.rowEnterStagger,
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/**
 * 刷新排序前记录每行当前的视觉位置，并清掉上次未完成的位移。
 * 记录的是视觉 top（含进行中的 transform），被下一轮打断时能从当前位置接着动。
 */
export function captureRowPositions(
  container: HTMLElement | null,
  selector = "[data-row]",
): RowPositions {
  const previous: RowPositions = new Map();
  if (container === null) {
    return previous;
  }
  const rows = Array.from(container.querySelectorAll<HTMLElement>(selector));
  for (const row of rows) {
    previous.set(row, row.getBoundingClientRect().top);
  }
  gsap.killTweensOf(rows);
  gsap.set(rows, { clearProps: "transform" });
  return previous;
}

/** 重排后让仍存在的行从旧视觉位置滑到新位置；可被下一次 capture 打断。 */
export function animateRowsToPositions(
  container: HTMLElement | null,
  previous: RowPositions,
  selector = "[data-row]",
): void {
  if (container === null || previous.size === 0) {
    return;
  }
  const rows = Array.from(container.querySelectorAll<HTMLElement>(selector));
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(rows);
  gsap.set(rows, { clearProps: "transform" });
  let moved = 0;
  for (const row of rows) {
    const oldTop = previous.get(row);
    if (oldTop === undefined) {
      continue;
    }
    const delta = oldTop - row.getBoundingClientRect().top;
    if (Math.abs(delta) < 0.5) {
      continue;
    }
    gsap.fromTo(
      row,
      { y: delta },
      {
        y: 0,
        duration: MOTION.reorder,
        ease: "power3.out",
        delay: moved * MOTION.reorderStagger,
        overwrite: true,
        clearProps: "transform",
      },
    );
    moved += 1;
  }
}

/** 标签区折叠/展开时只让容器高度平滑变化，避免弹窗整体瞬间跳动。 */
export function animateFoldHeight(element: HTMLElement, from: number, to: number): void {
  if (!allowed()) {
    gsap.killTweensOf(element);
    gsap.set(element, { clearProps: "height,overflow" });
    return;
  }
  if (Math.abs(from - to) < 1) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { height: from, overflow: "hidden" },
    {
      height: to,
      overflow: "hidden",
      duration: MOTION.fold,
      ease: "power2.out",
      overwrite: true,
      clearProps: "height,overflow",
    },
  );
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

/** 字数增加向右划，减少向左划，数字本身不参与动画。 */
export function animateWordCount(line: HTMLElement, direction: "up" | "down"): Animation | undefined {
  if (!allowed()) return;
  line.style.transformOrigin = direction === "up" ? "left" : "right";
  return line.animate([
    { transform: "scaleX(0)", opacity: 0 },
    { transform: "scaleX(1)", opacity: 0.75, offset: 0.45 },
    { transform: "scaleX(1)", opacity: 0 },
  ], { duration: 460, easing: "ease-out" });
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

/** 非当前页签小状态点显隐：出现轻弹，消失缩淡。 */
export function animateDotIn(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { opacity: 0, scale: 0.5 },
    {
      opacity: 1,
      scale: 1,
      duration: MOTION.dotIn,
      ease: "back.out(2)",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

export function animateDotOut(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.to(element, {
    opacity: 0,
    scale: 0.6,
    duration: MOTION.dotOut,
    ease: "power2.in",
    overwrite: true,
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
        duration: MOTION.settingsTab,
        ease: "back.out(1.8)",
        stagger: MOTION.settingsTabStagger,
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
        duration: MOTION.settingsPanel,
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
      duration: MOTION.panelSwitch,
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
        duration: MOTION.panelTabPop,
        ease: "back.out(2.4)",
        overwrite: true,
        clearProps: "transform",
      },
    );
  }
}

/** 选项卡片（主题/代码块）选中反馈：卡片轻弹回正，右上角选中标记弹入。 */
export function animateOptionCard(card: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(card);
  gsap.fromTo(
    card,
    { scale: 0.965 },
    {
      scale: 1,
      duration: MOTION.themeCard,
      ease: "elastic.out(1, 0.55)",
      overwrite: true,
      clearProps: "transform",
    },
  );
  const mark = card.querySelector<HTMLElement>(".theme-card__mark, .code-option__mark");
  if (mark !== null) {
    gsap.killTweensOf(mark);
    gsap.fromTo(
      mark,
      { scale: 0.3, opacity: 0.4 },
      {
        scale: 1,
        opacity: 1,
        duration: MOTION.themeMark,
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
      duration: MOTION.notice,
      ease: "back.out(1.8)",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 空态/失败态出现一次淡入。 */
export function animateEmptyState(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { opacity: 0, y: 4 },
    {
      opacity: 1,
      y: 0,
      duration: MOTION.emptyIn,
      ease: "power2.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 启动页选夹/失败卡片入场；只播一次。 */
export function animateBootCard(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { opacity: 0, y: 12, scale: 0.985 },
    {
      opacity: 1,
      y: 0,
      scale: 1,
      duration: MOTION.cardIn,
      ease: "power2.out",
      overwrite: true,
      clearProps: "opacity,transform",
    },
  );
}

/** 刷新排序按钮一次性转一圈，给点击一个明确确认。 */
export function spinOnce(element: HTMLElement): void {
  if (!allowed()) {
    return;
  }
  gsap.killTweensOf(element);
  gsap.fromTo(
    element,
    { rotation: 0 },
    {
      rotation: 360,
      duration: MOTION.spin,
      ease: "power2.out",
      overwrite: true,
      clearProps: "transform",
    },
  );
}

/** 远距离直接定位，避免快速掠过多屏正文。 */
export function chapterScroll(distance: number, height: number): ScrollBehavior {
  return allowed() && Math.abs(distance) < 2 * height ? "smooth" : "instant";
}

/** 用外框标记落点，不覆盖标题文字或写入可编辑区域。 */
export function markChapter(node: HTMLElement): Animation | undefined {
  if (!allowed()) return;
  if (node.tagName === "H1") {
    return node.animate([{ outline: "3px solid var(--brand)" }, { outline: "3px solid transparent" }], { duration: 800 });
  }
  return node.animate([
    { boxShadow: "inset 0 0 var(--brand-soft)" },
    { boxShadow: `inset ${node.offsetWidth}px 0 var(--brand-soft)`, offset: 0.35 },
    { boxShadow: `inset ${node.offsetWidth}px 0 transparent` },
  ], { duration: 800, easing: "ease-out" });
}
