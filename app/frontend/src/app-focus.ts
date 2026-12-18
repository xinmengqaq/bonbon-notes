/*
 * 根层焦点归属：只由 app.tsx 调用。
 * 新建成功后交给编辑器；普通关闭编辑弹窗时回到触发元素或其所在笔记行/合理邻居。
 * 删除确认、关窗确认的初始焦点不在这里改。
 */

export interface DialogFocusTarget {
  mode: "create" | "edit";
  noteId: string;
  notePath: string;
  trigger: HTMLElement | null;
}

export function restoreDialogFocus(closed: DialogFocusTarget): void {
  const trigger = closed.trigger;
  if (trigger !== null && trigger.isConnected && trigger.closest("[inert]") === null) {
    trigger.focus({ preventScroll: true });
    return;
  }
  if (closed.mode === "edit" && closed.noteId !== "") {
    const row =
      closed.notePath !== ""
        ? document.querySelector<HTMLElement>(
            `.note-row[data-note-key="${CSS.escape(closed.notePath)}"] .note`,
          )
        : null;
    if (row !== null) {
      row.focus({ preventScroll: true });
      return;
    }
  }
  const create = document.querySelector<HTMLElement>(
    ".library__new:not(:disabled), .tabs__add:not(:disabled), .pane-empty button",
  );
  if (create !== null) {
    create.focus({ preventScroll: true });
    return;
  }
  document.querySelector<HTMLElement>(".library__body")?.focus({ preventScroll: true });
}