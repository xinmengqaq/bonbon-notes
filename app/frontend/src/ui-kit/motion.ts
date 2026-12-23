/*
 * 全项目动效的唯一出口。
 * - 预设时长、缓动与 GSAP 参数全部在 MOTION 里；与 motion.css 的变量同一档位。
 * - 入场/退场、位移、缩放、重排、高度折叠走这里的预设函数。
 * - hover/focus/颜色/透明度等 CSS 过渡只引用 motion.css 导出的变量，功能模块不写魔法数字。
 * - 系统开了「减少动态」时全部跳过：不播放，也不留下半截的 opacity / transform。
 * - 第三方 md-blockkit 自带动效不归这里管。
 */
export {
  WORD_COUNT_MERGE_MS,
  motionExitMs,
  surfaceMotionAction,
  useMotionPresence,
  cancelMotion,
} from "./motion/base.ts";
export type { MotionExitKind, RowPositions } from "./motion/base.ts";
export {
  pressButton,
  pressButtonFromPointer,
  animateWordCount,
  animateDotIn,
  animateDotOut,
  animateSettingsEnter,
  animatePanelSwitch,
  animateOptionCard,
  animateNotice,
  animateEmptyState,
  animateBootCard,
  spinOnce,
  chapterScroll,
  markChapter,
} from "./motion/controls.ts";
export {
  staggerRows,
  animateRowsEnter,
  animateTabsEnter,
  captureRowPositions,
  animateRowsToPositions,
  animateFoldHeight,
} from "./motion/rows.ts";
export {
  animateDialogIn,
  animateDialogOut,
  animateMenuIn,
  animateMenuOut,
  animateTooltipIn,
  animateTooltipOut,
  animateToastIn,
  animateToastOut,
  settleToast,
} from "./motion/overlays.ts";
