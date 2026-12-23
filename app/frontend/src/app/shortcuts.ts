/*
 * 根层全局快捷键：
 * - 保存快捷键：编辑器外也能 Ctrl/Cmd+S，且不让 WebView 弹自己的保存页；
 * - 目录快捷键：只在目录拥有焦点、目标不是输入框或编辑器、没有菜单或弹窗、不在输入法组合中时生效。
 * 只由 App.tsx 调用；返回清理函数，Node 单测可注入事件宿主与焦点判定。
 */
import type { AutosaveStore } from "../features/autosave/store.ts";
import { pasteTargetFor } from "../features/library/clipboard.ts";
import { libraryOperationsFor } from "../features/library/operations.ts";
import {
  folderSelectionItem,
  parentFolderPath,
  sameSelectionItem,
} from "../features/library/selection.ts";
import type {
  SelectionItem,
  SelectionState,
  SelectionStore,
} from "../features/library/selection.ts";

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

/** 目录快捷键只在这些回调里落地；具体操作与弹窗仍归各自既有流程。 */
export interface LibraryShortcutDeps {
  selection: SelectionStore;
  /** 当前可见行（树模式含文件夹行，筛选模式只有结果笔记）。 */
  visible: () => readonly SelectionItem[];
  isFolderExpanded: (path: string) => boolean;
  /** 展开或折叠文件夹；折叠后的选区裁剪由目录监听可见行变化完成。 */
  toggleFolder: (path: string) => void;
  openNote: (item: SelectionItem & { kind: "note" }) => void;
  /** 单篇笔记 F2：走现有编辑流程。 */
  editNote: (item: SelectionItem & { kind: "note" }) => void;
  /** 单个焦点文件夹 F2：进入行内重命名。 */
  renameFolder: (item: SelectionItem & { kind: "folder" }) => void;
  /** 单篇笔记 Delete：走现有删除确认流程。 */
  deleteNote: (item: SelectionItem & { kind: "note" }) => void;
  /** 单文件夹与多选 Delete：把选择快照交给根层走检查/确认与删除。 */
  deleteSelection: (items: readonly SelectionItem[]) => void;
  /** Ctrl+C：把当前选中（或焦点对象）写入会话剪贴板。 */
  copySelection?: (items: readonly SelectionItem[]) => void;
  /** Ctrl+X：把当前选中（或焦点对象）写入会话剪贴板作为待移动剪切。 */
  cutSelection?: (items: readonly SelectionItem[]) => void;
  /** Ctrl+V：把剪贴板对象粘贴到焦点文件夹、笔记所在目录或根目录。 */
  pasteClipboard?: (dest: string) => void;
  /** Esc：有待取消的剪切时清掉并返回 true（优先于清空选择）；没有剪切时返回 false。 */
  cancelCut?: () => boolean;
  /** 单篇笔记 Ctrl+D：走现有单篇复制动作。 */
  duplicateNote: (item: SelectionItem & { kind: "note" }) => void;
  /** 仅笔记多选 Ctrl+D：把选中集合快照交给根层批量复制。 */
  duplicateNotes: (items: readonly (SelectionItem & { kind: "note" })[]) => void;
  /** Ctrl+N：走与工具栏「新建笔记」相同的入口，位置按当前选择推导。 */
  newNote: () => void;
  /** Ctrl+Shift+N：走与工具栏「新建文件夹」相同的入口，位置按当前选择推导。 */
  newFolder: () => void;
  /** Shift+F10：在焦点行打开页面右键菜单。 */
  openContextMenu: (item: SelectionItem) => void;
  /** 菜单、弹窗等浮层是否打开；打开时目录快捷键让位。 */
  isOverlayOpen?: () => boolean;
  /** 目录操作进行中；忙碌时不响应目录快捷键，防重复提交。 */
  isBusy?: () => boolean;
  /** 键盘事件宿主；默认 window，单测传假的。 */
  host?: KeydownHost;
  /** 事件目标是否在目录区域内；默认按 DOM 判定 `.library__body`。 */
  isDirectoryTarget?: (target: EventTarget | null) => boolean;
  /** 事件目标是否是输入框、文本框或编辑器；默认按 DOM 判定。 */
  isTextTarget?: (target: EventTarget | null) => boolean;
}

function isInLibraryDirectory(target: EventTarget | null): boolean {
  return (
    typeof Element !== "undefined" &&
    target instanceof Element &&
    target.closest(".library__body") !== null
  );
}

function isTextEntry(target: EventTarget | null): boolean {
  if (typeof Element === "undefined" || !(target instanceof Element)) {
    return false;
  }
  if (target.closest(".block-editor") !== null) {
    return true;
  }
  if (target instanceof HTMLElement && target.isContentEditable) {
    return true;
  }
  return target.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']") !== null;
}

function isNoteItem(item: SelectionItem): item is SelectionItem & { kind: "note" } {
  return item.kind === "note";
}

/** F2 与单篇 Delete 只作用于「选中的唯一一项是当前焦点上的笔记」；多选 Delete 按选区走确认。 */
function singleFocusedNote(state: SelectionState): (SelectionItem & { kind: "note" }) | null {
  if (state.selected.length !== 1) {
    return null;
  }
  const selected = state.selected[0]!;
  if (!isNoteItem(selected) || state.focus === null) {
    return null;
  }
  return sameSelectionItem(state.focus, selected) ? selected : null;
}

/** 单个文件夹 Delete 与单篇笔记同一规则：只有选中且焦点就在它上面时才请求删除。 */
function singleFocusedFolder(state: SelectionState): (SelectionItem & { kind: "folder" }) | null {
  if (state.selected.length !== 1) {
    return null;
  }
  const selected = state.selected[0]!;
  if (selected.kind !== "folder" || state.focus === null) {
    return null;
  }
  return sameSelectionItem(state.focus, selected) ? selected : null;
}

/**
 * 目录选择与快捷键：作用域判定先于所有按键，焦点不在目录、位于输入框或编辑器、
 * 浮层打开或输入法组合中时完全不介入（尤其不能抢编辑器/搜索框的 Ctrl+A、Delete）。
 * Delete 在单篇/单个焦点对象与多选（含文件夹与混合）上走同一删除请求入口。
 * F2 对单篇笔记走编辑流程，对单个焦点文件夹进入行内重命名；多选、混合、输入框与浮层不触发。
 * Ctrl+C/Ctrl+X 写会话剪贴板的复制/剪切，Ctrl+V 按剪贴板类型粘贴到焦点文件夹/笔记所在目录/根目录；
 * Esc 先取消剪切保留选择，没有剪切时才清空选择（配合目录操作都只在目录作用域内生效）。
 */
export function installLibraryShortcuts(deps: LibraryShortcutDeps): () => void {
  const host: KeydownHost = deps.host ?? window;
  const isDirectoryTarget = deps.isDirectoryTarget ?? isInLibraryDirectory;
  const isTextTarget = deps.isTextTarget ?? isTextEntry;
  const isOverlayOpen = deps.isOverlayOpen ?? (() => false);
  const isBusy = deps.isBusy ?? (() => false);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || event.key === "Process") {
      return;
    }
    if (!isDirectoryTarget(event.target) || isTextTarget(event.target)) {
      return;
    }
    if (isOverlayOpen() || isBusy()) {
      return;
    }
    if (event.altKey) {
      return;
    }

    const key = event.key;
    const ctrl = event.ctrlKey || event.metaKey;
    const shift = event.shiftKey;
    const selection = deps.selection;

    if (shift && !ctrl && key === "F10") {
      event.preventDefault();
      const focus = selection.get().focus;
      if (focus !== null) {
        deps.openContextMenu(focus);
      }
      return;
    }

    if (ctrl && !shift && key.toLowerCase() === "a") {
      event.preventDefault();
      selection.selectAll(deps.visible());
      return;
    }

    if (ctrl && key.toLowerCase() === "n") {
      event.preventDefault();
      if (shift) {
        deps.newFolder();
      } else {
        deps.newNote();
      }
      return;
    }

    if (ctrl && !shift && key.toLowerCase() === "c") {
      if (deps.copySelection === undefined) {
        return;
      }
      const state = selection.get();
      const items =
        state.selected.length > 0
          ? state.selected
          : state.focus === null
            ? []
            : [state.focus];
      if (items.length === 0) {
        return;
      }
      event.preventDefault();
      deps.copySelection(items);
      return;
    }

    if (ctrl && !shift && key.toLowerCase() === "x") {
      if (deps.cutSelection === undefined) {
        return;
      }
      const state = selection.get();
      const items =
        state.selected.length > 0
          ? state.selected
          : state.focus === null
            ? []
            : [state.focus];
      if (items.length === 0) {
        return;
      }
      event.preventDefault();
      deps.cutSelection(items);
      return;
    }

    if (ctrl && !shift && key.toLowerCase() === "v") {
      if (deps.pasteClipboard === undefined) {
        return;
      }
      event.preventDefault();
      deps.pasteClipboard(pasteTargetFor(selection.get().focus));
      return;
    }

    if (ctrl && !shift && key.toLowerCase() === "d") {
      const state = selection.get();
      if (state.selected.length === 1) {
        const note = singleFocusedNote(state);
        if (note === null) {
          return;
        }
        event.preventDefault();
        deps.duplicateNote(note);
        return;
      }
      // 多选仅笔记复制按选区触发（与多选删除一致）；含文件夹或混合选择不触发。
      const operations = libraryOperationsFor(state.selected);
      if (!operations.actions.some((action) => action.id === "duplicate")) {
        return;
      }
      event.preventDefault();
      deps.duplicateNotes(state.selected.filter(isNoteItem));
      return;
    }

    if (key === "ArrowUp" || key === "ArrowDown") {
      if (ctrl && shift) {
        return;
      }
      const visible = deps.visible();
      if (visible.length === 0) {
        return;
      }
      const direction = key === "ArrowDown" ? 1 : -1;
      event.preventDefault();
      if (ctrl) {
        selection.moveFocus(visible, direction);
      } else {
        selection.move(visible, direction, shift);
      }
      return;
    }

    if (key === "ArrowLeft" || key === "ArrowRight") {
      if (ctrl || shift) {
        return;
      }
      const focus = selection.get().focus;
      if (focus === null) {
        return;
      }
      const visible = deps.visible();
      if (key === "ArrowLeft") {
        if (focus.kind === "folder") {
          if (deps.isFolderExpanded(focus.path)) {
            event.preventDefault();
            deps.toggleFolder(focus.path);
            return;
          }
          const parent = parentFolderPath(focus.path);
          if (parent !== null) {
            event.preventDefault();
            selection.click(folderSelectionItem(parent), visible);
          }
          return;
        }
        const parent = parentFolderPath(focus.path);
        if (parent !== null) {
          event.preventDefault();
          selection.click(folderSelectionItem(parent), visible);
        }
        return;
      }
      if (focus.kind !== "folder") {
        return;
      }
      if (!deps.isFolderExpanded(focus.path)) {
        event.preventDefault();
        deps.toggleFolder(focus.path);
        return;
      }
      const index = visible.findIndex((item) => sameSelectionItem(item, focus));
      const next = index >= 0 ? visible[index + 1] : undefined;
      if (next !== undefined && parentFolderPath(next.path) === focus.path) {
        event.preventDefault();
        selection.click(next, visible);
      }
      return;
    }

    if (key === "Enter" && !ctrl && !shift) {
      const focus = selection.get().focus;
      if (focus === null) {
        return;
      }
      event.preventDefault();
      if (focus.kind === "folder") {
        deps.toggleFolder(focus.path);
      } else {
        deps.openNote(focus);
      }
      return;
    }

    if (key === " " && !ctrl && !shift) {
      if (selection.get().focus === null) {
        return;
      }
      event.preventDefault();
      selection.toggleFocused();
      return;
    }

    if ((key === "Home" || key === "End") && !ctrl && !shift) {
      const visible = deps.visible();
      if (visible.length === 0) {
        return;
      }
      event.preventDefault();
      selection.moveToEdge(visible, key === "Home" ? "start" : "end");
      return;
    }

    if (key === "Escape" && !ctrl && !shift) {
      if (deps.cancelCut?.() === true) {
        event.preventDefault();
        return;
      }
      const state = selection.get();
      if (state.selected.length === 0 && state.anchor === null) {
        return;
      }
      event.preventDefault();
      selection.clearSelection();
      return;
    }

    if (key === "Delete" && !ctrl && !shift) {
      const state = selection.get();
      const note = singleFocusedNote(state);
      if (note !== null) {
        event.preventDefault();
        deps.deleteNote(note);
        return;
      }
      const folder = singleFocusedFolder(state);
      if (folder !== null) {
        event.preventDefault();
        deps.deleteSelection([folder]);
        return;
      }
      // 多选与菜单一致按选区删除（仅笔记、仅文件夹或混合）；单选但焦点被移走不按选中项猜目标。
      if (state.selected.length <= 1) {
        return;
      }
      const operations = libraryOperationsFor(state.selected);
      if (!operations.actions.some((action) => action.id === "delete")) {
        return;
      }
      event.preventDefault();
      deps.deleteSelection(state.selected);
      return;
    }

    if (key === "F2" && !ctrl && !shift) {
      const state = selection.get();
      const note = singleFocusedNote(state);
      if (note !== null) {
        event.preventDefault();
        deps.editNote(note);
        return;
      }
      const folder = singleFocusedFolder(state);
      if (folder !== null) {
        event.preventDefault();
        deps.renameFolder(folder);
      }
    }
  };

  host.addEventListener("keydown", onKeyDown);
  return () => {
    host.removeEventListener("keydown", onKeyDown);
  };
}
