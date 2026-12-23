import { gsap } from "gsap";
import { allowed, MOTION } from "./base.ts";
import type { RowPositions } from "./base.ts";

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
