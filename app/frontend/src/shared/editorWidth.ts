/* 纸面宽度偏好与拖拽/键盘换算的纯规则；后端 settings/editor_width.go 保持同样的范围。 */
export const DEFAULT_EDITOR_WIDTH = 856;
export const MIN_EDITOR_WIDTH = 480;
export const MAX_EDITOR_WIDTH = 16384;
export const EDITOR_WIDTH_STEP = 16;

export function isValidEditorWidth(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_EDITOR_WIDTH &&
    value <= MAX_EDITOR_WIDTH
  );
}

/** 按当前纸面容器可用宽度收住宽度；可用宽度更小时以可用宽度为上限。 */
export function clampEditorWidth(width: number, available = MAX_EDITOR_WIDTH): number {
  const limit = Number.isFinite(available) ? Math.floor(available) : MAX_EDITOR_WIDTH;
  const upper = Math.min(MAX_EDITOR_WIDTH, Math.max(MIN_EDITOR_WIDTH, limit));
  const lower = Math.min(MIN_EDITOR_WIDTH, upper);
  if (!Number.isFinite(width)) {
    return lower;
  }
  return Math.min(upper, Math.max(lower, Math.round(width)));
}

/** 纸面居中：右缘每移动 1px，宽度变化 2px，握柄跟手。 */
export function editorWidthFromDrag(
  startWidth: number,
  deltaX: number,
  available: number,
): number {
  return clampEditorWidth(startWidth + deltaX * 2, available);
}
