import { gsap } from "gsap";
import { allowed, MOTION } from "./base.ts";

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
