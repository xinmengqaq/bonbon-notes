import assert from "node:assert/strict";
import { test } from "node:test";
import { installLibraryShortcuts, installSaveShortcut } from "./app-shortcuts.ts";
import type { KeydownHost } from "./app-shortcuts.ts";
import type { SaveFailure } from "./features/autosave/store.ts";
import {
  createSelectionStore,
  folderSelectionItem,
  noteSelectionItem,
  selectionKey,
} from "./features/library/selection.ts";

interface FakeEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  isComposing: boolean;
  target: EventTarget | null;
  prevented: boolean;
  preventDefault(): void;
}

function keyEvent(
  init: {
    key?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    isComposing?: boolean;
    target?: EventTarget | null;
  } = {},
): FakeEvent {
  const event: FakeEvent = {
    key: init.key ?? "s",
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    shiftKey: init.shiftKey ?? false,
    altKey: init.altKey ?? false,
    isComposing: init.isComposing ?? false,
    target: init.target ?? null,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
  };
  return event;
}

function harness(
  options: {
    open?: boolean;
    failure?: SaveFailure | null;
    activeId?: string | null;
    editorTarget?: boolean;
  } = {},
) {
  const calls: string[] = [];
  let listener: ((event: KeyboardEvent) => void) | null = null;
  const host: KeydownHost = {
    addEventListener(type, callback) {
      calls.push(`add:${type}`);
      listener = callback;
    },
    removeEventListener(type, callback) {
      calls.push(`remove:${type}`);
      if (listener === callback) {
        listener = null;
      }
    },
  };
  const cleanup = installSaveShortcut({
    autosave: {
      failure: () => options.failure ?? null,
      saveNow: (id) => calls.push(`save:${id}`),
    },
    settings: { get: () => ({ open: options.open ?? false }) },
    activeId: options.activeId === undefined ? "n1" : options.activeId,
    host,
    isEditorTarget: () => options.editorTarget ?? false,
  });
  return {
    calls,
    cleanup,
    hasListener: () => listener !== null,
    emit(event: FakeEvent) {
      listener?.(event as unknown as KeyboardEvent);
    },
  };
}

test("安装监听并在清理时移除同一个监听", () => {
  const h = harness();
  assert.equal(h.hasListener(), true);
  assert.deepEqual(h.calls, ["add:keydown"]);

  h.cleanup();
  assert.equal(h.hasListener(), false);
  assert.deepEqual(h.calls, ["add:keydown", "remove:keydown"]);

  const event = keyEvent({ ctrlKey: true });
  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown", "remove:keydown"]);
});

test("Ctrl+S 和 Cmd+S 拦下默认保存页并立刻保存当前篇", () => {
  const h = harness();

  const ctrl = keyEvent({ ctrlKey: true, key: "S" });
  h.emit(ctrl);
  assert.equal(ctrl.prevented, true);

  const meta = keyEvent({ metaKey: true });
  h.emit(meta);
  assert.equal(meta.prevented, true);
  assert.deepEqual(h.calls, ["add:keydown", "save:n1", "save:n1"]);
});

test("不是保存组合键时不拦截也不保存", () => {
  const h = harness();

  for (const event of [
    keyEvent({ key: "s" }),
    keyEvent({ key: "a", ctrlKey: true }),
    keyEvent({ key: "a", metaKey: true }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("设置弹窗打开时忽略保存快捷键", () => {
  const h = harness({ open: true });
  const event = keyEvent({ ctrlKey: true });

  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("事件目标在编辑器内时交给编辑器，不拦截也不保存", () => {
  const h = harness({ editorTarget: true });
  const event = keyEvent({ ctrlKey: true });

  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("有保存失败或没有当前篇时仍拦默认保存页但不触发保存", () => {
  const failed = harness({
    failure: {
      key: "一.md|n1",
      id: "n1",
      path: "一.md",
      title: "一",
      message: "保存失败",
      code: 2002,
      kind: "io",
      disk: null,
      acknowledged: false,
      pendingAction: null,
      actionError: null,
    },
  });
  const failedEvent = keyEvent({ ctrlKey: true });
  failed.emit(failedEvent);
  assert.equal(failedEvent.prevented, true);
  assert.deepEqual(failed.calls, ["add:keydown"]);

  const empty = harness({ activeId: null });
  const emptyEvent = keyEvent({ metaKey: true });
  empty.emit(emptyEvent);
  assert.equal(emptyEvent.prevented, true);
  assert.deepEqual(empty.calls, ["add:keydown"]);
});

const folderWork = folderSelectionItem("工作");
const folderMeeting = folderSelectionItem("工作/会议");
const noteMon = noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" });
const noteTue = noteSelectionItem({ id: "n2", path: "工作/会议/周二.md" });
const folderStudy = folderSelectionItem("学习");
const noteRoot = noteSelectionItem({ id: "n4", path: "根.md" });
/** 学习已折叠时的可见行，与 selection.test.ts 保持同一套样例。 */
const TREE_VISIBLE = [folderWork, folderMeeting, noteMon, noteTue, folderStudy, noteRoot];

function libraryHarness(
  options: {
    directory?: boolean;
    text?: boolean;
    overlay?: boolean;
    busy?: boolean;
    expanded?: string[];
    cutActive?: boolean;
  } = {},
) {
  const store = createSelectionStore();
  const calls: string[] = [];
  const expanded = new Set(options.expanded ?? ["工作", "工作/会议", "学习"]);
  let cutActive = options.cutActive ?? false;
  let listener: ((event: KeyboardEvent) => void) | null = null;
  const host: KeydownHost = {
    addEventListener(type, callback) {
      calls.push(`add:${type}`);
      listener = callback;
    },
    removeEventListener(type, callback) {
      calls.push(`remove:${type}`);
      if (listener === callback) {
        listener = null;
      }
    },
  };
  const cleanup = installLibraryShortcuts({
    selection: store,
    visible: () => TREE_VISIBLE,
    isFolderExpanded: (path) => expanded.has(path),
    toggleFolder: (path) => {
      calls.push(`toggle:${path}`);
      if (expanded.has(path)) {
        expanded.delete(path);
      } else {
        expanded.add(path);
      }
    },
    openNote: (item) => calls.push(`open:${item.path}`),
    editNote: (item) => calls.push(`edit:${item.path}`),
    renameFolder: (item) => calls.push(`rename:${item.path}`),
    deleteNote: (item) => calls.push(`delete:${item.path}`),
    deleteSelection: (items) =>
      calls.push(
        `delete-selection:${items.map((item) => `${item.kind}:${item.path}`).join(",")}`,
      ),
    duplicateNote: (item) => calls.push(`duplicate:${item.path}`),
    duplicateNotes: (items) =>
      calls.push(`duplicate-many:${items.map((item) => item.path).join(",")}`),
    copySelection: (items) =>
      calls.push(`copy:${items.map((item) => `${item.kind}:${item.path}`).join(",")}`),
    cutSelection: (items) =>
      calls.push(`cut:${items.map((item) => `${item.kind}:${item.path}`).join(",")}`),
    pasteClipboard: (dest) => calls.push(`paste:${dest}`),
    cancelCut: () => {
      if (!cutActive) {
        return false;
      }
      cutActive = false;
      calls.push("cancel-cut");
      return true;
    },
    newNote: () => calls.push("new-note"),
    newFolder: () => calls.push("new-folder"),
    openContextMenu: (item) => calls.push(`menu:${item.path}`),
    isOverlayOpen: () => options.overlay ?? false,
    isBusy: () => options.busy ?? false,
    host,
    isDirectoryTarget: () => options.directory ?? true,
    isTextTarget: () => options.text ?? false,
  });
  return {
    store,
    calls,
    expanded,
    cleanup,
    hasListener: () => listener !== null,
    emit(event: FakeEvent) {
      listener?.(event as unknown as KeyboardEvent);
    },
  };
}

function actionCalls(h: ReturnType<typeof libraryHarness>): string[] {
  return h.calls.filter((call) => !call.startsWith("add:") && !call.startsWith("remove:"));
}

test("目录快捷键安装监听、清理时移除，并在清理后不再响应", () => {
  const h = libraryHarness();
  assert.equal(h.hasListener(), true);

  h.cleanup();
  assert.equal(h.hasListener(), false);
  h.store.click(noteMon, TREE_VISIBLE);
  const event = keyEvent({ key: "ArrowDown" });
  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.store.get().selected, [noteMon]);
  assert.deepEqual(h.calls, ["add:keydown", "remove:keydown"]);
});

test("作用域：焦点不在目录内（编辑器）时所有目录快捷键都不生效", () => {
  const h = libraryHarness({ directory: false, text: true });
  h.store.click(noteMon, TREE_VISIBLE);
  const before = h.store.get();

  for (const event of [
    keyEvent({ key: "ArrowDown" }),
    keyEvent({ key: "a", ctrlKey: true }),
    keyEvent({ key: "c", ctrlKey: true }),
    keyEvent({ key: "x", ctrlKey: true }),
    keyEvent({ key: "v", ctrlKey: true }),
    keyEvent({ key: "Delete" }),
    keyEvent({ key: "F2" }),
    keyEvent({ key: "F10", shiftKey: true }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.store.get(), before);
  assert.deepEqual(actionCalls(h), []);
});

test("作用域：焦点在目录内但目标是输入框或重命名框时不触发目录操作，也不拦 Ctrl+A/Delete", () => {
  const h = libraryHarness({ directory: true, text: true });
  h.store.click(noteMon, TREE_VISIBLE);
  const before = h.store.get();

  for (const event of [
    keyEvent({ key: "a", ctrlKey: true }),
    keyEvent({ key: "Delete" }),
    keyEvent({ key: "ArrowDown" }),
    keyEvent({ key: "c", ctrlKey: true }),
    keyEvent({ key: "x", ctrlKey: true }),
    keyEvent({ key: "v", ctrlKey: true }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.store.get(), before);
  assert.deepEqual(actionCalls(h), []);
});

test("作用域：弹窗打开或菜单打开时不触发目录操作", () => {
  for (const label of ["弹窗", "菜单"]) {
    const h = libraryHarness({ overlay: true, cutActive: true });
    h.store.click(noteMon, TREE_VISIBLE);
    const before = h.store.get();

    for (const event of [
      keyEvent({ key: "ArrowDown" }),
      keyEvent({ key: "a", ctrlKey: true }),
      keyEvent({ key: "x", ctrlKey: true }),
      keyEvent({ key: "Delete" }),
      keyEvent({ key: "F2" }),
      keyEvent({ key: "F10", shiftKey: true }),
      keyEvent({ key: "Escape" }),
    ]) {
      h.emit(event);
      assert.equal(event.prevented, false, label);
    }
    assert.deepEqual(h.store.get(), before, label);
    assert.deepEqual(actionCalls(h), [], label);
  }
});

test("作用域：输入法组合中不触发目录快捷键", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);
  const before = h.store.get();

  for (const event of [
    keyEvent({ key: "a", ctrlKey: true, isComposing: true }),
    keyEvent({ key: "Delete", isComposing: true }),
    keyEvent({ key: "ArrowDown", isComposing: true }),
    keyEvent({ key: "Process" }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.store.get(), before);
  assert.deepEqual(actionCalls(h), []);
});

test("目录内 Ctrl+C/Ctrl+X 把选中对象写入剪贴板、Ctrl+V 按焦点目标粘贴，Ctrl+A 只选可见行", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const copy = keyEvent({ key: "c", ctrlKey: true });
  h.emit(copy);
  assert.equal(copy.prevented, true);
  assert.deepEqual(actionCalls(h), ["copy:note:工作/会议/周一.md"]);
  assert.deepEqual(h.store.get().selected, [noteMon]);

  const cut = keyEvent({ key: "x", ctrlKey: true });
  h.emit(cut);
  assert.equal(cut.prevented, true);
  assert.deepEqual(actionCalls(h).at(-1), "cut:note:工作/会议/周一.md");
  assert.deepEqual(h.store.get().selected, [noteMon]);

  const pasteFolder = keyEvent({ key: "v", ctrlKey: true });
  h.emit(pasteFolder);
  assert.equal(pasteFolder.prevented, true);
  assert.deepEqual(actionCalls(h).at(-1), "paste:工作/会议");

  // 焦点笔记在根目录 → 粘贴到根目录；无焦点 → 根目录。
  h.store.setFocus(noteRoot);
  h.emit(keyEvent({ key: "v", ctrlKey: true }));
  assert.deepEqual(actionCalls(h).at(-1), "paste:");
  h.store.setFocus(null);
  h.emit(keyEvent({ key: "v", ctrlKey: true }));
  assert.deepEqual(actionCalls(h).at(-1), "paste:");

  // 清除选择保留焦点时，Ctrl+C/Ctrl+X 复制或剪切焦点对象；Cmd 组合同样处理。
  h.store.clearSelection();
  h.store.setFocus(folderMeeting);
  h.emit(keyEvent({ key: "c", metaKey: true }));
  assert.deepEqual(actionCalls(h).at(-1), "copy:folder:工作/会议");
  h.emit(keyEvent({ key: "x", metaKey: true }));
  assert.deepEqual(actionCalls(h).at(-1), "cut:folder:工作/会议");

  h.store.click(noteMon, TREE_VISIBLE);
  const selectAll = keyEvent({ key: "a", ctrlKey: true });
  h.emit(selectAll);
  assert.equal(selectAll.prevented, true);
  assert.deepEqual(h.store.get().selected, TREE_VISIBLE);
});

test("Esc 先取消剪切并保留选择，没有剪切时才清空选择保留焦点", () => {
  const h = libraryHarness({ cutActive: true });
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.click(noteTue, TREE_VISIBLE, { ctrl: true });

  const cancelCut = keyEvent({ key: "Escape" });
  h.emit(cancelCut);
  assert.equal(cancelCut.prevented, true);
  assert.deepEqual(actionCalls(h), ["cancel-cut"]);
  assert.deepEqual(h.store.get().selected, [noteMon, noteTue]);

  const clearSelection = keyEvent({ key: "Escape" });
  h.emit(clearSelection);
  assert.equal(clearSelection.prevented, true);
  assert.deepEqual(h.store.get(), {
    selected: [],
    focus: noteTue,
    anchor: null,
  });
  assert.deepEqual(actionCalls(h), ["cancel-cut"]);
});

test("↑/↓ 替换选区；Shift+↑/↓ 连续选择；Ctrl+↑/↓ 只移动焦点不改选择", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const down = keyEvent({ key: "ArrowDown" });
  h.emit(down);
  assert.equal(down.prevented, true);
  assert.deepEqual(h.store.get(), { selected: [noteTue], focus: noteTue, anchor: noteTue });

  const up = keyEvent({ key: "ArrowUp" });
  h.emit(up);
  assert.deepEqual(h.store.get(), { selected: [noteMon], focus: noteMon, anchor: noteMon });

  const shiftDown = keyEvent({ key: "ArrowDown", shiftKey: true });
  h.emit(shiftDown);
  assert.equal(shiftDown.prevented, true);
  assert.deepEqual(h.store.get().selected, [noteMon, noteTue]);
  assert.deepEqual(h.store.get().focus, noteTue);
  assert.deepEqual(h.store.get().anchor, noteMon);

  const shiftDownAgain = keyEvent({ key: "ArrowDown", shiftKey: true });
  h.emit(shiftDownAgain);
  assert.deepEqual(h.store.get().selected, [noteMon, noteTue, folderStudy]);

  h.store.click(noteMon, TREE_VISIBLE);
  const ctrlDown = keyEvent({ key: "ArrowDown", ctrlKey: true });
  h.emit(ctrlDown);
  assert.equal(ctrlDown.prevented, true);
  assert.deepEqual(h.store.get(), { selected: [noteMon], focus: noteTue, anchor: noteMon });

  const ctrlUp = keyEvent({ key: "ArrowUp", ctrlKey: true, shiftKey: true });
  h.emit(ctrlUp);
  assert.equal(ctrlUp.prevented, false);
  assert.deepEqual(h.store.get(), { selected: [noteMon], focus: noteTue, anchor: noteMon });
  assert.deepEqual(actionCalls(h), []);
});

test("← 折叠已展开文件夹；已折叠则定位父目录；笔记定位其所在文件夹", () => {
  const h = libraryHarness({ expanded: ["工作", "工作/会议", "学习"] });
  h.store.click(folderMeeting, TREE_VISIBLE);

  const collapse = keyEvent({ key: "ArrowLeft" });
  h.emit(collapse);
  assert.equal(collapse.prevented, true);
  assert.deepEqual(actionCalls(h), ["toggle:工作/会议"]);
  assert.equal(h.expanded.has("工作/会议"), false);

  // 已折叠（集合里没了）→ 定位到父文件夹 工作。
  const toParent = keyEvent({ key: "ArrowLeft" });
  h.emit(toParent);
  assert.equal(toParent.prevented, true);
  assert.deepEqual(h.store.get(), { selected: [folderWork], focus: folderWork, anchor: folderWork });

  // 顶层文件夹已折叠 → 没有父目录，不动作。
  h.store.click(folderWork, TREE_VISIBLE);
  h.expanded.delete("工作");
  const top = keyEvent({ key: "ArrowLeft" });
  h.emit(top);
  assert.equal(top.prevented, false);
  assert.deepEqual(h.store.get().selected, [folderWork]);

  // 笔记 → 所在文件夹。
  h.store.click(noteMon, TREE_VISIBLE);
  const noteLeft = keyEvent({ key: "ArrowLeft" });
  h.emit(noteLeft);
  assert.equal(noteLeft.prevented, true);
  assert.deepEqual(h.store.get(), {
    selected: [folderMeeting],
    focus: folderMeeting,
    anchor: folderMeeting,
  });

  // 根目录笔记没有父文件夹。
  h.store.click(noteRoot, TREE_VISIBLE);
  const rootLeft = keyEvent({ key: "ArrowLeft" });
  h.emit(rootLeft);
  assert.equal(rootLeft.prevented, false);
  assert.deepEqual(h.store.get().selected, [noteRoot]);
});

test("→ 展开折叠文件夹；已展开则进入首个子项；没有子项或笔记上不动作", () => {
  const h = libraryHarness({ expanded: ["工作"] });
  h.store.click(folderStudy, TREE_VISIBLE);

  const expand = keyEvent({ key: "ArrowRight" });
  h.emit(expand);
  assert.equal(expand.prevented, true);
  assert.deepEqual(actionCalls(h), ["toggle:学习"]);
  assert.equal(h.expanded.has("学习"), true);
  assert.deepEqual(h.store.get().selected, [folderStudy]);

  h.store.click(folderWork, TREE_VISIBLE);
  const intoChild = keyEvent({ key: "ArrowRight" });
  h.emit(intoChild);
  assert.equal(intoChild.prevented, true);
  assert.deepEqual(h.store.get(), {
    selected: [folderMeeting],
    focus: folderMeeting,
    anchor: folderMeeting,
  });

  // 学习已展开但下一行是根目录笔记，不是它的子项。
  h.store.click(folderStudy, TREE_VISIBLE);
  const noChild = keyEvent({ key: "ArrowRight" });
  h.emit(noChild);
  assert.equal(noChild.prevented, false);
  assert.deepEqual(h.store.get().selected, [folderStudy]);

  h.store.click(noteMon, TREE_VISIBLE);
  const onNote = keyEvent({ key: "ArrowRight" });
  h.emit(onNote);
  assert.equal(onNote.prevented, false);
});

test("Enter 展开/折叠文件夹或打开笔记；Space 切换焦点项选中状态", () => {
  const h = libraryHarness();
  h.store.click(folderStudy, TREE_VISIBLE);
  const enterFolder = keyEvent({ key: "Enter" });
  h.emit(enterFolder);
  assert.equal(enterFolder.prevented, true);
  assert.deepEqual(actionCalls(h), ["toggle:学习"]);
  assert.deepEqual(h.store.get().selected, [folderStudy]);

  h.store.click(noteMon, TREE_VISIBLE);
  const enterNote = keyEvent({ key: "Enter" });
  h.emit(enterNote);
  assert.equal(enterNote.prevented, true);
  assert.deepEqual(actionCalls(h), ["toggle:学习", "open:工作/会议/周一.md"]);
  assert.deepEqual(h.store.get().selected, [noteMon]);

  h.store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  const space = keyEvent({ key: " " });
  h.emit(space);
  assert.equal(space.prevented, true);
  assert.deepEqual(h.store.get().selected, [noteMon]);
  assert.deepEqual(h.store.get().focus, noteTue);
  assert.deepEqual(h.store.get().anchor, noteTue);

  const copy = keyEvent({ key: "c", ctrlKey: true });
  h.emit(copy);
  assert.equal(copy.prevented, true);
  assert.deepEqual(actionCalls(h), [
    "toggle:学习",
    "open:工作/会议/周一.md",
    "copy:note:工作/会议/周一.md",
  ]);
});

test("Home/End 选中首末行；Ctrl+A 只选可见行且不递归隐藏子项；Esc 清空选择保留焦点", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const end = keyEvent({ key: "End" });
  h.emit(end);
  assert.equal(end.prevented, true);
  assert.deepEqual(h.store.get(), { selected: [noteRoot], focus: noteRoot, anchor: noteRoot });

  const home = keyEvent({ key: "Home" });
  h.emit(home);
  assert.equal(home.prevented, true);
  assert.deepEqual(h.store.get(), { selected: [folderWork], focus: folderWork, anchor: folderWork });

  const selectAll = keyEvent({ key: "a", ctrlKey: true });
  h.emit(selectAll);
  assert.equal(selectAll.prevented, true);
  const keys = h.store.get().selected.map(selectionKey);
  assert.equal(keys.length, TREE_VISIBLE.length);
  assert.deepEqual(keys, TREE_VISIBLE.map(selectionKey));
  assert.equal(keys.includes(selectionKey(noteSelectionItem({ id: "n3", path: "学习/Go.md" }))), false);

  const escape = keyEvent({ key: "Escape" });
  h.emit(escape);
  assert.equal(escape.prevented, true);
  assert.deepEqual(h.store.get(), {
    selected: [],
    focus: folderWork,
    anchor: null,
  });

  const escapeAgain = keyEvent({ key: "Escape" });
  h.emit(escapeAgain);
  assert.equal(escapeAgain.prevented, false);
  assert.deepEqual(actionCalls(h), []);
});

test("Shift+F10 打开焦点行的右键菜单；没有焦点行时不打开但拦住默认菜单", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);
  const open = keyEvent({ key: "F10", shiftKey: true });
  h.emit(open);
  assert.equal(open.prevented, true);
  assert.deepEqual(actionCalls(h), ["menu:工作/会议/周一.md"]);
  assert.deepEqual(h.store.get().selected, [noteMon]);

  const empty = libraryHarness();
  const none = keyEvent({ key: "F10", shiftKey: true });
  empty.emit(none);
  assert.equal(none.prevented, true);
  assert.deepEqual(actionCalls(empty), []);
});

test("Delete：单篇笔记/单个焦点文件夹/多选（仅笔记、仅文件夹、混合）走删除入口；F2 在单篇笔记编辑、单个焦点文件夹进入重命名", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const del = keyEvent({ key: "Delete" });
  h.emit(del);
  assert.equal(del.prevented, true);
  const f2 = keyEvent({ key: "F2" });
  h.emit(f2);
  assert.equal(f2.prevented, true);
  assert.deepEqual(actionCalls(h), [
    "delete:工作/会议/周一.md",
    "edit:工作/会议/周一.md",
  ]);

  // 单个文件夹：Delete 走同一删除入口；F2 进入行内重命名。
  h.store.clear();
  h.store.click(folderWork, TREE_VISIBLE);
  const folderDelete = keyEvent({ key: "Delete" });
  h.emit(folderDelete);
  assert.equal(folderDelete.prevented, true);
  const folderF2 = keyEvent({ key: "F2" });
  h.emit(folderF2);
  assert.equal(folderF2.prevented, true);
  assert.deepEqual(actionCalls(h), [
    "delete:工作/会议/周一.md",
    "edit:工作/会议/周一.md",
    "delete-selection:folder:工作",
    "rename:工作",
  ]);

  // 仅笔记多选：Delete 按选区走批量删除；F2 不是单个焦点对象，不动作。
  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  const multiDelete = keyEvent({ key: "Delete" });
  h.emit(multiDelete);
  assert.equal(multiDelete.prevented, true);
  const multiF2 = keyEvent({ key: "F2" });
  h.emit(multiF2);
  assert.equal(multiF2.prevented, false);
  assert.deepEqual(actionCalls(h), [
    "delete:工作/会议/周一.md",
    "edit:工作/会议/周一.md",
    "delete-selection:folder:工作",
    "rename:工作",
    "delete-selection:note:工作/会议/周一.md,note:工作/会议/周二.md",
  ]);

  // 多选但焦点被 Ctrl+↑/↓ 移到别处：Delete 仍按选区，与菜单/工具栏一致。
  h.store.setFocus(folderStudy);
  const focusedElsewhere = keyEvent({ key: "Delete" });
  h.emit(focusedElsewhere);
  assert.equal(focusedElsewhere.prevented, true);
  assert.deepEqual(
    actionCalls(h).at(-1),
    "delete-selection:note:工作/会议/周一.md,note:工作/会议/周二.md",
  );

  // 仅文件夹多选：Delete 把完整选区交给根层归并检查。
  h.store.clear();
  h.store.click(folderWork, TREE_VISIBLE);
  h.store.click(folderStudy, TREE_VISIBLE, { ctrl: true });
  const foldersDelete = keyEvent({ key: "Delete" });
  h.emit(foldersDelete);
  assert.equal(foldersDelete.prevented, true);
  assert.match(actionCalls(h).at(-1) ?? "", /^delete-selection:folder:工作,folder:学习$/);

  // 混合选择（文件夹 + 笔记）：Delete 同样按选区请求，不静默只删其中笔记。
  h.store.clear();
  h.store.click(folderWork, TREE_VISIBLE);
  h.store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  const mixedDelete = keyEvent({ key: "Delete" });
  h.emit(mixedDelete);
  assert.equal(mixedDelete.prevented, true);
  const mixedF2 = keyEvent({ key: "F2" });
  h.emit(mixedF2);
  assert.equal(mixedF2.prevented, false);
  assert.deepEqual(
    actionCalls(h).at(-1),
    "delete-selection:folder:工作,note:工作/会议/周一.md",
  );

  // 单选对象但焦点被 Ctrl+↑/↓ 移到别处：不按选中项猜目标（笔记与文件夹同一规则）。
  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.moveFocus(TREE_VISIBLE, 1);
  const movedDelete = keyEvent({ key: "Delete" });
  h.emit(movedDelete);
  assert.equal(movedDelete.prevented, false);

  h.store.clear();
  h.store.click(folderWork, TREE_VISIBLE);
  h.store.moveFocus(TREE_VISIBLE, 1);
  const movedFolderDelete = keyEvent({ key: "Delete" });
  h.emit(movedFolderDelete);
  assert.equal(movedFolderDelete.prevented, false);
  assert.equal(
    actionCalls(h).filter((call) => call.startsWith("delete-selection")).length,
    5,
  );
});

test("Ctrl+D：单篇焦点笔记与仅笔记多选复制；含文件夹/混合/单选焦点移走/带 Shift 不触发", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const single = keyEvent({ key: "d", ctrlKey: true });
  h.emit(single);
  assert.equal(single.prevented, true);
  assert.deepEqual(actionCalls(h), ["duplicate:工作/会议/周一.md"]);

  const meta = keyEvent({ key: "D", metaKey: true });
  h.emit(meta);
  assert.equal(meta.prevented, true);
  assert.deepEqual(actionCalls(h), [
    "duplicate:工作/会议/周一.md",
    "duplicate:工作/会议/周一.md",
  ]);

  // 多选仅笔记按选区触发批量，即使焦点被 Ctrl+↑/↓ 移到别处。
  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  h.store.setFocus(folderStudy);
  const multi = keyEvent({ key: "d", ctrlKey: true });
  h.emit(multi);
  assert.equal(multi.prevented, true);
  assert.deepEqual(actionCalls(h).at(-1), "duplicate-many:工作/会议/周一.md,工作/会议/周二.md");

  // 仅文件夹、混合选择都不触发。
  h.store.clear();
  h.store.click(folderWork, TREE_VISIBLE);
  h.store.click(folderStudy, TREE_VISIBLE, { ctrl: true });
  const folders = keyEvent({ key: "d", ctrlKey: true });
  h.emit(folders);
  assert.equal(folders.prevented, false);

  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.click(folderStudy, TREE_VISIBLE, { ctrl: true });
  const mixed = keyEvent({ key: "d", ctrlKey: true });
  h.emit(mixed);
  assert.equal(mixed.prevented, false);

  // 单选笔记但焦点被 Ctrl+↑/↓ 移到别处：不按选中项猜目标。
  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.moveFocus(TREE_VISIBLE, 1);
  const elsewhere = keyEvent({ key: "d", ctrlKey: true });
  h.emit(elsewhere);
  assert.equal(elsewhere.prevented, false);

  // Ctrl+Shift+D 与带 Alt 不触发。
  h.store.clear();
  h.store.click(noteMon, TREE_VISIBLE);
  for (const event of [
    keyEvent({ key: "d", ctrlKey: true, shiftKey: true }),
    keyEvent({ key: "d", ctrlKey: true, altKey: true }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.equal(actionCalls(h).length, 3);
});

test("Ctrl+D 作用域：输入法组合、浮层、忙碌、目录外与输入框都不触发", () => {
  const cases: { label: string; options: Parameters<typeof libraryHarness>[0]; event: FakeEvent }[] = [
    {
      label: "输入法组合",
      options: {},
      event: keyEvent({ key: "d", ctrlKey: true, isComposing: true }),
    },
    { label: "Process", options: {}, event: keyEvent({ key: "Process", ctrlKey: true }) },
    {
      label: "浮层",
      options: { overlay: true },
      event: keyEvent({ key: "d", ctrlKey: true }),
    },
    { label: "忙碌", options: { busy: true }, event: keyEvent({ key: "d", ctrlKey: true }) },
    {
      label: "目录外",
      options: { directory: false },
      event: keyEvent({ key: "d", ctrlKey: true }),
    },
    { label: "输入框", options: { text: true }, event: keyEvent({ key: "d", ctrlKey: true }) },
  ];
  for (const item of cases) {
    const h = libraryHarness(item.options);
    h.store.click(noteMon, TREE_VISIBLE);
    const before = h.store.get();
    h.emit(item.event);
    assert.equal(item.event.prevented, false, item.label);
    assert.deepEqual(h.store.get(), before, item.label);
    assert.deepEqual(actionCalls(h), [], item.label);
  }
});

test("目录忙碌时目录快捷键不响应，不重复提交", () => {
  const h = libraryHarness({ busy: true });
  h.store.click(noteMon, TREE_VISIBLE);
  h.store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  h.store.setFocus(noteMon);
  const before = h.store.get();

  for (const event of [
    keyEvent({ key: "Delete" }),
    keyEvent({ key: "a", ctrlKey: true }),
    keyEvent({ key: "x", ctrlKey: true }),
    keyEvent({ key: "ArrowDown" }),
    keyEvent({ key: "Escape" }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.store.get(), before);
  assert.deepEqual(actionCalls(h), []);
});

test("Ctrl+S 与目录快捷键共存：目录内保存照常，编辑器/输入框内都不介入", () => {
  const listeners: ((event: KeyboardEvent) => void)[] = [];
  const host: KeydownHost = {
    addEventListener(_type, callback) {
      listeners.push(callback);
    },
    removeEventListener(_type, callback) {
      const index = listeners.indexOf(callback);
      if (index >= 0) {
        listeners.splice(index, 1);
      }
    },
  };
  const calls: string[] = [];
  let directory = true;
  let editor = false;
  installSaveShortcut({
    autosave: {
      failure: () => null,
      saveNow: (id) => calls.push(`save:${id}`),
    },
    settings: { get: () => ({ open: false }) },
    activeId: "n1",
    host,
    isEditorTarget: () => editor,
  });
  const store = createSelectionStore();
  installLibraryShortcuts({
    selection: store,
    visible: () => TREE_VISIBLE,
    isFolderExpanded: () => true,
    toggleFolder: (path) => calls.push(`toggle:${path}`),
    openNote: (item) => calls.push(`open:${item.path}`),
    editNote: (item) => calls.push(`edit:${item.path}`),
    renameFolder: (item) => calls.push(`rename:${item.path}`),
    deleteNote: (item) => calls.push(`delete:${item.path}`),
    deleteSelection: (items) =>
      calls.push(
        `delete-selection:${items.map((item) => `${item.kind}:${item.path}`).join(",")}`,
      ),
    duplicateNote: (item) => calls.push(`duplicate:${item.path}`),
    duplicateNotes: (items) =>
      calls.push(`duplicate-many:${items.map((item) => item.path).join(",")}`),
    copySelection: (items) =>
      calls.push(`copy:${items.map((item) => `${item.kind}:${item.path}`).join(",")}`),
    pasteClipboard: (dest) => calls.push(`paste:${dest}`),
    newNote: () => calls.push("new-note"),
    newFolder: () => calls.push("new-folder"),
    openContextMenu: (item) => calls.push(`menu:${item.path}`),
    host,
    isDirectoryTarget: () => directory,
    isTextTarget: () => editor,
  });
  const emit = (event: FakeEvent) => {
    for (const listener of listeners) {
      listener(event as unknown as KeyboardEvent);
    }
  };

  const saveInDirectory = keyEvent({ key: "s", ctrlKey: true });
  emit(saveInDirectory);
  assert.equal(saveInDirectory.prevented, true);
  assert.deepEqual(calls, ["save:n1"]);
  assert.deepEqual(store.get(), { selected: [], focus: null, anchor: null });

  directory = false;
  editor = true;
  const saveInEditor = keyEvent({ key: "s", ctrlKey: true });
  emit(saveInEditor);
  assert.equal(saveInEditor.prevented, false);
  assert.deepEqual(calls, ["save:n1"]);
});

test("Ctrl+N 新建笔记、Ctrl+Shift+N 新建文件夹；不猜位置，由根层按选中推导", () => {
  const h = libraryHarness();
  h.store.click(noteMon, TREE_VISIBLE);

  const note = keyEvent({ key: "n", ctrlKey: true });
  h.emit(note);
  assert.equal(note.prevented, true);
  assert.deepEqual(actionCalls(h), ["new-note"]);

  const folder = keyEvent({ key: "N", ctrlKey: true, shiftKey: true });
  h.emit(folder);
  assert.equal(folder.prevented, true);
  assert.deepEqual(actionCalls(h), ["new-note", "new-folder"]);

  const meta = keyEvent({ key: "n", metaKey: true });
  h.emit(meta);
  assert.equal(meta.prevented, true);
  assert.deepEqual(actionCalls(h), ["new-note", "new-folder", "new-note"]);

  // 带 Alt 不触发（与其它目录快捷键一致）。
  const alt = keyEvent({ key: "n", ctrlKey: true, altKey: true });
  h.emit(alt);
  assert.equal(alt.prevented, false);
  assert.equal(actionCalls(h).length, 3);
});

test("Ctrl+N / Ctrl+Shift+N 作用域：输入框、编辑器、浮层、忙碌、输入法组合与目录外都不触发", () => {
  const cases: {
    label: string;
    options: Parameters<typeof libraryHarness>[0];
    event: FakeEvent;
  }[] = [
    {
      label: "输入法组合",
      options: {},
      event: keyEvent({ key: "n", ctrlKey: true, isComposing: true }),
    },
    { label: "Process", options: {}, event: keyEvent({ key: "Process", ctrlKey: true }) },
    { label: "浮层", options: { overlay: true }, event: keyEvent({ key: "n", ctrlKey: true }) },
    { label: "忙碌", options: { busy: true }, event: keyEvent({ key: "N", ctrlKey: true, shiftKey: true }) },
    { label: "目录外", options: { directory: false }, event: keyEvent({ key: "n", ctrlKey: true }) },
    { label: "输入框", options: { text: true }, event: keyEvent({ key: "n", ctrlKey: true }) },
  ];
  for (const item of cases) {
    const h = libraryHarness(item.options);
    h.store.click(noteMon, TREE_VISIBLE);
    const before = h.store.get();
    h.emit(item.event);
    assert.equal(item.event.prevented, false, item.label);
    assert.deepEqual(h.store.get(), before, item.label);
    assert.deepEqual(actionCalls(h), [], item.label);
  }
});
