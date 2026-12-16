/**
 * 切到另一篇前先让正文失焦。
 * md-blockkit 只在正文失焦时应用外部 value；少了这一下，编辑中直接切页签会把上一篇的正文当成下一篇的。
 */
export function leaveEditor(): void {
  const active = document.activeElement;
  if (active instanceof HTMLElement && active.closest(".block-editor") !== null) {
    active.blur();
  }
}
