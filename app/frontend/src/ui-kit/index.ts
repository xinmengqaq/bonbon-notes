/*
 * UI 的唯一出口：features/ 只许从这里拿组件和样式。
 * 顺序有意义：editor-map.css 必须在 md-blockkit/style.css 之后覆盖变量。
 */
import "md-blockkit/style.css";
import "./fonts.css";
import "./tokens.css";
import "./motion.css";
import "./themes/blossom.css";
import "./themes/editor-map.css";
import "./themes/blossom-editor.css";

export { blossomSwatches } from "./themes/blossom.ts";

export { BrandMark } from "./components/BrandMark.tsx";
export type { BrandMarkProps } from "./components/BrandMark.tsx";
export { Button } from "./components/Button.tsx";
export type { ButtonProps } from "./components/Button.tsx";
export { ConfirmDialog } from "./components/ConfirmDialog.tsx";
export type { ConfirmDialogAction, ConfirmDialogProps } from "./components/ConfirmDialog.tsx";
export { ConfirmSummary } from "./components/ConfirmSummary.tsx";
export type { ConfirmSummaryProps } from "./components/ConfirmSummary.tsx";
export { CornerNotice } from "./components/CornerNotice.tsx";
export type { CornerNoticeProps } from "./components/CornerNotice.tsx";
export type {
  ConfirmSummaryEmpty,
  ConfirmSummaryFlowNode,
  ConfirmSummaryFlowResult,
  ConfirmSummaryIcon,
  ConfirmSummaryListItem,
  ConfirmSummarySection,
  ConfirmSummaryStat,
  ConfirmSummaryTone,
} from "./components/confirmSummary.ts";
export { Dialog } from "./components/Dialog.tsx";
export type { DialogProps } from "./components/Dialog.tsx";
export { EmptyState } from "./components/EmptyState.tsx";
export type { EmptyStateProps } from "./components/EmptyState.tsx";
export { ErrorBoundary } from "./components/ErrorBoundary.tsx";
export { Field } from "./components/Field.tsx";
export type { FieldProps } from "./components/Field.tsx";
export { IconButton } from "./components/IconButton.tsx";
export type { IconButtonProps } from "./components/IconButton.tsx";
export { InlineNotice } from "./components/InlineNotice.tsx";
export type { InlineNoticeProps, InlineNoticeTone } from "./components/InlineNotice.tsx";
export { Menu } from "./components/Menu.tsx";
export type { MenuItem, MenuPoint, MenuProps } from "./components/Menu.tsx";
export { Select } from "./components/Select.tsx";
export { Tag } from "./components/Tag.tsx";
export type { TagProps } from "./components/Tag.tsx";
export { TagInput } from "./components/TagInput.tsx";
export type { TagInputProps } from "./components/TagInput.tsx";
export { Toast } from "./components/Toast.tsx";
export type { ToastProps, ToastTone } from "./components/Toast.tsx";
export { Tabs } from "./components/Tabs.tsx";
export type { TabEntry, TabsProps } from "./components/Tabs.tsx";
export { Tooltip } from "./components/Tooltip.tsx";
export type { TooltipProps, TooltipSide } from "./components/Tooltip.tsx";
export { Icon } from "./icons.ts";
export type { IconName } from "./icons.ts";
export {
  chapterScroll,
  markChapter,
  animateBootCard,
  animateDialogIn,
  animateDialogOut,
  animateDotIn,
  animateDotOut,
  animateEmptyState,
  animateFoldHeight,
  animateMenuIn,
  animateMenuOut,
  animateNotice,
  animatePanelSwitch,
  animateRowsEnter,
  animateRowsToPositions,
  animateSettingsEnter,
  animateTabsEnter,
  animateOptionCard,
  animateToastIn,
  animateToastOut,
  animateTooltipIn,
  animateTooltipOut,
  animateWordCount,
  cancelMotion,
  captureRowPositions,
  motionExitMs,
  pressButtonFromPointer,
  settleToast,
  spinOnce,
  staggerRows,
  useMotionPresence,
} from "./motion.ts";
export { WORD_COUNT_MERGE_MS } from "./motion.ts";
export type { MotionExitKind, RowPositions } from "./motion.ts";
