/**
 * 切到另一篇前先让正文失焦。
 * md-blockkit 只在正文失焦时应用外部 value；少了这一下，编辑中直接切页签会把上一篇的正文当成下一篇的。
 * 窗口不在前台时 blur() 只清 activeElement、不派发 focusout，编辑器会一直停在聚焦状态并把新 value 挂起；
 * 没观察到原生 focusout 时补发一次，让失焦约定在任何窗口状态下都成立。
 */
export function leaveEditor(): void {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active.closest(".block-editor") === null) {
    return;
  }
  let focusLost = false;
  const markFocusLost = (): void => {
    focusLost = true;
  };
  active.addEventListener("focusout", markFocusLost, { once: true });
  active.blur();
  active.removeEventListener("focusout", markFocusLost);
  if (!focusLost) {
    active.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
  }
}

/**
 * 新建成功后把焦点移到编辑器可编辑区域，用户可以直接继续写。
 * 空编辑器还没有可编辑段落时，按一次空白处的点击唤出尾段草稿并聚焦。
 */
export function focusEditorArea(): boolean {
  const editor = document.querySelector<HTMLElement>(".paper__block-editor");
  if (editor === null) {
    return false;
  }
  const input = editor.querySelector<HTMLElement>("[data-editor-input]");
  if (input !== null) {
    input.focus({ preventScroll: true });
    return true;
  }
  const documentElement = editor.querySelector<HTMLElement>(".block-editor__document");
  if (documentElement === null) {
    return false;
  }
  const rect = documentElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) {
    return false;
  }
  const x = rect.left + Math.min(24, Math.max(1, rect.width / 4));
  const y = rect.top + Math.min(40, Math.max(1, rect.height / 4));
  documentElement.dispatchEvent(
    new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: x,
      clientY: y,
      button: 0,
    }),
  );
  return document.activeElement instanceof HTMLElement && editor.contains(document.activeElement);
}
