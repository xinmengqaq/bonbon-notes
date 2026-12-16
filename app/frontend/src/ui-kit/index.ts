/*
 * UI 的唯一出口：features/ 只许从这里拿组件和样式。
 * 顺序有意义：editor-map.css 必须在 md-blockkit/style.css 之后覆盖变量。
 */
import "md-blockkit/style.css";
import "./tokens.css";
import "./themes/blossom.css";
import "./themes/editor-map.css";

export { BrandMark } from "./components/BrandMark.tsx";
export type { BrandMarkProps } from "./components/BrandMark.tsx";
export { Button } from "./components/Button.tsx";
export type { ButtonProps } from "./components/Button.tsx";
export { ConfirmDialog } from "./components/ConfirmDialog.tsx";
export type { ConfirmDialogAction, ConfirmDialogProps } from "./components/ConfirmDialog.tsx";
export { Dialog } from "./components/Dialog.tsx";
export type { DialogProps } from "./components/Dialog.tsx";
export { EmptyState } from "./components/EmptyState.tsx";
export type { EmptyStateProps } from "./components/EmptyState.tsx";
export { ErrorBoundary } from "./components/ErrorBoundary.tsx";
export { Field } from "./components/Field.tsx";
export type { FieldProps } from "./components/Field.tsx";
export { IconButton } from "./components/IconButton.tsx";
export type { IconButtonProps } from "./components/IconButton.tsx";
export { Menu } from "./components/Menu.tsx";
export type { MenuItem, MenuProps } from "./components/Menu.tsx";
export { Tag } from "./components/Tag.tsx";
export type { TagProps } from "./components/Tag.tsx";
export { TagInput } from "./components/TagInput.tsx";
export type { TagInputProps } from "./components/TagInput.tsx";
export { Toast } from "./components/Toast.tsx";
export type { ToastProps } from "./components/Toast.tsx";
export { Icon } from "./icons.ts";
export type { IconName } from "./icons.ts";
export { staggerRows } from "./motion.ts";
export {
  animateDialogIn,
  animateDialogOut,
  animateNotice,
  animatePanelSwitch,
  animateSettingsEnter,
  animateThemeCard,
  pressButton,
} from "./motion.ts";
