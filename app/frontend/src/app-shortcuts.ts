/*
 * 根层全局快捷键：编辑器外也能 Ctrl/Cmd+S，且不让 WebView 弹自己的保存页。
 * 只由 app.tsx 调用；返回清理函数，Node 单测可注入事件宿主与编辑器判定。
 */
import type { AutosaveStore } from "./features/autosave/store.ts";

export interface KeydownHost {
  addEventListener(type: "keydown", listener: (event: KeyboardEvent) => void): void;
  removeEventListener(type: "keydown", listener: (event: KeyboardEvent) => void): void;
}

export interface SaveShortcutDeps {
  autosave: Pick<AutosaveStore, "failure" | "saveNow">;
  settings: { get(): { open: boolean } };
  activeId: string | null;
  /** 键盘事件宿主；默认 window，单测传假的。 */
  host?: KeydownHost;
  /** 事件目标是否在 .block-editor 内；默认按 DOM 判定，单测可替换。 */
  isEditorTarget?: (target: EventTarget | null) => boolean;
}

function isInBlockEditor(target: EventTarget | null): boolean {
  return (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(".block-editor") !== null
  );
}

/**
 * 编辑器只有自己聚焦时才收到 Ctrl+S（交给 md-blockkit）；
 * 焦点在目录、页签等别处时由这里拦下默认保存页并立刻保存当前篇。
 */
export function installSaveShortcut(deps: SaveShortcutDeps): () => void {
  const host: KeydownHost = deps.host ?? window;
  const isEditorTarget = deps.isEditorTarget ?? isInBlockEditor;
  const onKeyDown = (event: KeyboardEvent): void => {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== "s") {
      return;
    }
    if (deps.settings.get().open) {
      return;
    }
    if (isEditorTarget(event.target)) {
      return;
    }
    event.preventDefault();
    if (deps.autosave.failure() === null && deps.activeId !== null) {
      deps.autosave.saveNow(deps.activeId);
    }
  };
  host.addEventListener("keydown", onKeyDown);
  return () => {
    host.removeEventListener("keydown", onKeyDown);
  };
}
