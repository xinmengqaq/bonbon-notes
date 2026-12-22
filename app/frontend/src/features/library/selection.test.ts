import assert from "node:assert/strict";
import { test } from "node:test";
import {
  collapseHidesFocus,
  createSelectionStore,
  folderSelectionItem,
  noteSelectionItem,
  restoreHiddenRowFocus,
  sameSelectionItem,
  selectionItemsInTree,
  selectionKey,
  selectionRange,
  selectionSignature,
} from "./selection.ts";
import type { FocusableRowElement, SelectionItem } from "./selection.ts";

const folderWork = folderSelectionItem("工作");
const folderMeeting = folderSelectionItem("工作/会议");
const noteMon = noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" });
const noteTue = noteSelectionItem({ id: "n2", path: "工作/会议/周二.md" });
const folderStudy = folderSelectionItem("学习");
const noteGo = noteSelectionItem({ id: "n3", path: "学习/Go.md" });
const noteRoot = noteSelectionItem({ id: "n4", path: "根.md" });

/** 学习已折叠时的可见行：文件夹行仍可见，里面的 Go 笔记隐藏。 */
const TREE_VISIBLE = [folderWork, folderMeeting, noteMon, noteTue, folderStudy, noteRoot];
/** 筛选模式的可见行：只有笔记，没有文件夹行。 */
const FILTER_VISIBLE = [noteMon, noteTue, noteRoot];

function treeRows() {
  return [
    { id: "n1", path: "工作/会议/周一.md" },
    { id: "n2", path: "工作/会议/周二.md" },
    { id: "n3", path: "学习/Go.md" },
    { id: "n4", path: "根.md" },
  ];
}

test("初始没有选中项，焦点与锚点为空", () => {
  const store = createSelectionStore();
  assert.deepEqual(store.get(), { selected: [], focus: null, anchor: null });
});

test("单击只选中当前项，并把它设为焦点与锚点；再次单击同一项不重复通知", () => {
  const store = createSelectionStore();
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  store.click(folderWork, TREE_VISIBLE);
  assert.deepEqual(store.get(), { selected: [folderWork], focus: folderWork, anchor: folderWork });
  assert.equal(notified, 1);

  store.click(folderWork, TREE_VISIBLE);
  assert.equal(notified, 1);
});

test("Ctrl 单击追加和取消选中，不重复，焦点跟到点击项，锚点也移到点击项", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE);
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });

  assert.deepEqual(store.get(), {
    selected: [folderWork, noteMon],
    focus: noteMon,
    anchor: noteMon,
  });

  store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  assert.deepEqual(store.get().selected, [folderWork, noteMon, noteTue]);

  store.click(folderWork, TREE_VISIBLE, { ctrl: true });
  assert.deepEqual(store.get(), {
    selected: [noteMon, noteTue],
    focus: folderWork,
    anchor: folderWork,
  });
});

test("Shift 单击按可见行顺序选范围（含文件夹行），终点与起点顺序无关，重复 Shift 从同一锚点收放", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);
  store.click(noteRoot, TREE_VISIBLE, { shift: true });

  assert.deepEqual(store.get(), {
    selected: [noteMon, noteTue, folderStudy, noteRoot],
    focus: noteRoot,
    anchor: noteMon,
  });

  store.click(noteTue, TREE_VISIBLE, { shift: true });
  assert.deepEqual(store.get().selected, [noteMon, noteTue]);
  assert.deepEqual(store.get().focus, noteTue);
  assert.deepEqual(store.get().anchor, noteMon);

  // 反向点击也按可见顺序返回（锚点仍在 周一）。
  store.click(folderWork, TREE_VISIBLE, { shift: true });
  assert.deepEqual(store.get().selected, [folderWork, folderMeeting, noteMon]);
});

test("Shift 范围经过折叠文件夹只包含可见行，不含隐藏子项", () => {
  const store = createSelectionStore();
  // 学习文件夹已折叠，Go 笔记不在可见行里。
  store.click(noteMon, TREE_VISIBLE);
  store.click(noteRoot, TREE_VISIBLE, { shift: true });
  const keys = store.get().selected.map(selectionKey);

  assert.deepEqual(store.get().selected, [noteMon, noteTue, folderStudy, noteRoot]);
  assert.equal(keys.includes(selectionKey(noteGo)), false);
});

test("Ctrl+Shift 单击把范围追加到现有选区并保留锚点，不产生重复项", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE);
  store.click(noteRoot, TREE_VISIBLE, { shift: true });
  // 选区是工作、会议、周一、周二、学习、根；锚点在 工作。
  store.click(noteMon, TREE_VISIBLE, { shift: true, ctrl: true });
  assert.deepEqual(store.get().selected.map(selectionKey), [
    selectionKey(folderWork),
    selectionKey(folderMeeting),
    selectionKey(noteMon),
    selectionKey(noteTue),
    selectionKey(folderStudy),
    selectionKey(noteRoot),
  ]);
  assert.deepEqual(store.get().anchor, folderWork);

  // 在现有选区之外追加一段范围。
  store.clear();
  store.click(folderStudy, TREE_VISIBLE);
  store.click(noteRoot, TREE_VISIBLE, { shift: true, ctrl: true });
  assert.deepEqual(store.get().selected, [folderStudy, noteRoot]);
  assert.deepEqual(store.get().anchor, folderStudy);
});

test("没有锚点时 Shift 单击只选中点击项，并把锚点放在它上面", () => {
  const store = createSelectionStore();
  store.click(noteTue, TREE_VISIBLE, { shift: true });
  assert.deepEqual(store.get(), { selected: [noteTue], focus: noteTue, anchor: noteTue });
});

test("父子同时选中原样保留：Ctrl、Shift、全选都不在选层做归并", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE, { ctrl: true });
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  assert.deepEqual(store.get().selected, [folderWork, noteMon]);

  store.selectAll(TREE_VISIBLE);
  const selected = store.get().selected;
  assert.equal(selected.some((item) => sameSelectionItem(item, folderWork)), true);
  assert.equal(selected.some((item) => sameSelectionItem(item, noteMon)), true);
  // 全选不包含被折叠隐藏的 Go。
  assert.equal(selected.some((item) => sameSelectionItem(item, noteGo)), false);
});

test("Ctrl+A 只选可见行；筛选模式只选结果中的笔记", () => {
  const tree = createSelectionStore();
  tree.selectAll(TREE_VISIBLE);
  assert.deepEqual(tree.get(), {
    selected: TREE_VISIBLE,
    focus: folderWork,
    anchor: folderWork,
  });
  // 已有可见焦点时保留焦点。
  tree.clear();
  tree.click(noteTue, TREE_VISIBLE);
  tree.selectAll(TREE_VISIBLE);
  assert.deepEqual(tree.get().focus, noteTue);
  assert.deepEqual(tree.get().anchor, noteTue);

  const filtered = createSelectionStore();
  filtered.selectAll(FILTER_VISIBLE);
  assert.deepEqual(filtered.get(), {
    selected: FILTER_VISIBLE,
    focus: noteMon,
    anchor: noteMon,
  });

  const empty = createSelectionStore();
  empty.selectAll([]);
  assert.deepEqual(empty.get(), { selected: [], focus: null, anchor: null });
});

test("右键未选中项改为单选它；右键已选中项保留选区只移焦点；右键空白清空全部", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);
  store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  // 选区 [周一, 周二]，锚点在 周二；右键未选中的根笔记 → 单选它。
  store.selectForMenu(noteRoot);
  assert.deepEqual(store.get(), { selected: [noteRoot], focus: noteRoot, anchor: noteRoot });

  // 右键已选中的文件夹（多选状态）→ 保留选区，焦点跟到它，锚点不动。
  store.selectForMenu(folderWork);
  store.selectForMenu(noteRoot);
  assert.deepEqual(store.get().selected, [noteRoot]);
  store.click(folderWork, TREE_VISIBLE, { ctrl: true });
  const before = store.get();
  assert.deepEqual(store.get().selected, [noteRoot, folderWork]);
  store.selectForMenu(noteRoot);
  assert.deepEqual(store.get().selected, [noteRoot, folderWork]);
  assert.deepEqual(store.get().focus, noteRoot);
  assert.deepEqual(store.get().anchor, before.anchor);

  store.selectForMenu(folderWork);
  assert.deepEqual(store.get().selected, [noteRoot, folderWork]);
  assert.deepEqual(store.get().focus, folderWork);

  store.clear();
  assert.deepEqual(store.get(), { selected: [], focus: null, anchor: null });
});

test("清空在已为空时不重复通知；Esc 清空选中与锚点但保留焦点", () => {
  const store = createSelectionStore();
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  store.clear();
  assert.equal(notified, 0);

  store.click(folderWork, TREE_VISIBLE);
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  store.clearSelection();
  assert.deepEqual(store.get(), { selected: [], focus: noteMon, anchor: null });
  assert.equal(notified, 3);

  store.clearSelection();
  assert.equal(notified, 3);
});

test("折叠文件夹移除被隐藏子项的选中，焦点回到父文件夹，不自动选中父文件夹", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE);
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  store.click(noteRoot, TREE_VISIBLE, { ctrl: true });
  // 焦点放到将被折叠隐藏的笔记上；锚点也在隐藏子项上。
  store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  assert.deepEqual(store.get().selected, [folderWork, noteMon, noteRoot, noteTue]);

  store.collapseFolder("工作");
  assert.deepEqual(store.get().selected, [folderWork, noteRoot]);
  assert.deepEqual(store.get().focus, folderWork);
  assert.equal(store.get().anchor, null);
});

test("折叠未选中的父文件夹时焦点回到父文件夹，但不把父文件夹加入选区", () => {
  const store = createSelectionStore();
  store.click(noteRoot, TREE_VISIBLE);
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  assert.deepEqual(store.get().selected, [noteRoot, noteMon]);

  store.collapseFolder("工作");
  assert.deepEqual(store.get().selected, [noteRoot]);
  assert.deepEqual(store.get().focus, folderWork);
  assert.deepEqual(store.get().anchor, null);
});

test("折叠全部后按可见行裁剪：焦点落到最近的可见祖先文件夹", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE);
  store.click(folderMeeting, TREE_VISIBLE, { ctrl: true });
  store.click(folderStudy, TREE_VISIBLE, { ctrl: true });
  store.click(noteRoot, TREE_VISIBLE, { ctrl: true });
  // 最后加选隐藏的周一笔记，让焦点与锚点都落在将被隐藏的行上。
  store.click(noteMon, TREE_VISIBLE, { ctrl: true });

  // 全部折叠后只剩顶层文件夹和根目录笔记可见。
  const visible = [folderWork, folderStudy, noteRoot];
  store.pruneToVisible(visible);
  assert.deepEqual(store.get(), {
    selected: [folderWork, folderStudy, noteRoot],
    focus: folderWork,
    anchor: null,
  });

  // 焦点在隐藏的嵌套文件夹上时，回到最近的可见祖先。
  const nested = createSelectionStore();
  nested.setFocus(folderMeeting);
  nested.pruneToVisible([folderWork, folderStudy, noteRoot]);
  assert.deepEqual(nested.get().focus, folderWork);
});

test("筛选模式下不可见的选中项被裁剪", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);
  store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  store.pruneToVisible([noteMon, noteRoot]);
  assert.deepEqual(store.get(), {
    selected: [noteMon],
    focus: null,
    anchor: null,
  });
  store.pruneToVisible([noteRoot]);
  assert.deepEqual(store.get(), { selected: [], focus: null, anchor: null });
});

test("上下方向键替换选区；边界不循环；没有焦点时从首行/末行开始", () => {
  const store = createSelectionStore();
  store.move(TREE_VISIBLE, 1, false);
  assert.deepEqual(store.get(), { selected: [folderWork], focus: folderWork, anchor: folderWork });

  store.move(TREE_VISIBLE, 1, false);
  assert.deepEqual(store.get().selected, [folderMeeting]);
  store.move(TREE_VISIBLE, -1, false);
  store.move(TREE_VISIBLE, -1, false);
  assert.deepEqual(store.get().selected, [folderWork]);
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  store.move(TREE_VISIBLE, -1, false);
  assert.deepEqual(store.get().selected, [folderWork]);
  assert.equal(notified, 0);

  const empty = createSelectionStore();
  empty.move(TREE_VISIBLE, -1, false);
  assert.deepEqual(empty.get(), { selected: [noteRoot], focus: noteRoot, anchor: noteRoot });
});

test("Shift+↑/↓ 从锚点连续选择，可扩展也可收缩", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);

  store.move(TREE_VISIBLE, 1, true);
  assert.deepEqual(store.get(), {
    selected: [noteMon, noteTue],
    focus: noteTue,
    anchor: noteMon,
  });
  store.move(TREE_VISIBLE, 1, true);
  assert.deepEqual(store.get().selected, [noteMon, noteTue, folderStudy]);
  store.move(TREE_VISIBLE, -1, true);
  store.move(TREE_VISIBLE, -1, true);
  assert.deepEqual(store.get().selected, [noteMon]);
  assert.deepEqual(store.get().focus, noteMon);
  assert.deepEqual(store.get().anchor, noteMon);
});

test("Ctrl+↑/↓ 只移动焦点，不改变选中集合与锚点", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);
  store.moveFocus(TREE_VISIBLE, 1);
  assert.deepEqual(store.get(), {
    selected: [noteMon],
    focus: noteTue,
    anchor: noteMon,
  });
  store.moveFocus(TREE_VISIBLE, 1);
  assert.deepEqual(store.get().focus, folderStudy);
  assert.deepEqual(store.get().selected, [noteMon]);
  assert.deepEqual(store.get().anchor, noteMon);

  store.moveFocus(TREE_VISIBLE, -1);
  store.moveFocus(TREE_VISIBLE, -1);
  store.moveFocus(TREE_VISIBLE, -1);
  assert.deepEqual(store.get().focus, folderMeeting);
  store.moveFocus(TREE_VISIBLE, -1);
  assert.deepEqual(store.get().focus, folderWork);
  const atTop = store.get();
  store.moveFocus(TREE_VISIBLE, -1);
  assert.equal(store.get(), atTop);

  const empty = createSelectionStore();
  empty.moveFocus(TREE_VISIBLE, 1);
  assert.deepEqual(empty.get(), { selected: [], focus: folderWork, anchor: null });
  empty.moveFocus(TREE_VISIBLE, -1);
  empty.moveFocus(TREE_VISIBLE, 1);
  empty.moveFocus(TREE_VISIBLE, 1);
  empty.moveFocus(TREE_VISIBLE, 1);
  empty.moveFocus(TREE_VISIBLE, 1);
  empty.moveFocus(TREE_VISIBLE, 1);
  assert.deepEqual(empty.get().focus, noteRoot);
  assert.deepEqual(empty.get().selected, []);
  assert.equal(empty.get().anchor, null);
});

test("Home/End 选中首行和末行；Space 切换焦点项选中状态", () => {
  const store = createSelectionStore();
  store.moveToEdge(TREE_VISIBLE, "end");
  assert.deepEqual(store.get(), { selected: [noteRoot], focus: noteRoot, anchor: noteRoot });
  store.moveToEdge(TREE_VISIBLE, "start");
  assert.deepEqual(store.get(), { selected: [folderWork], focus: folderWork, anchor: folderWork });

  store.click(noteMon, TREE_VISIBLE);
  store.click(noteTue, TREE_VISIBLE, { ctrl: true });
  store.toggleFocused();
  assert.deepEqual(store.get().selected, [noteMon]);
  assert.deepEqual(store.get().focus, noteTue);
  assert.deepEqual(store.get().anchor, noteTue);
  store.toggleFocused();
  assert.deepEqual(store.get().selected, [noteMon, noteTue]);
});

test("setFocus 只改焦点；折叠/可见性到选择项转换按树可见行顺序", () => {
  const store = createSelectionStore();
  store.click(noteRoot, TREE_VISIBLE);
  store.setFocus(noteMon);
  assert.deepEqual(store.get(), { selected: [noteRoot], focus: noteMon, anchor: noteRoot });
  store.setFocus(noteMon);
  assert.deepEqual(store.get().focus, noteMon);

  const visible = selectionItemsInTree(treeRows(), new Set(["学习"]));
  const keys = visible.map(selectionKey);
  assert.equal(keys.includes(selectionKey(folderWork)), true);
  assert.equal(keys.includes(selectionKey(folderMeeting)), true);
  assert.equal(keys.includes(selectionKey(noteMon)), true);
  assert.equal(keys.includes(selectionKey(noteTue)), true);
  assert.equal(keys.includes(selectionKey(folderStudy)), true);
  assert.equal(keys.includes(selectionKey(noteGo)), false);
  assert.equal(keys.includes(selectionKey(noteRoot)), true);
  // 文件夹行一定在它的笔记之前。
  assert.ok(keys.indexOf(selectionKey(folderMeeting)) < keys.indexOf(selectionKey(noteMon)));
  assert.ok(keys.indexOf(selectionKey(noteMon)) < keys.indexOf(selectionKey(noteTue)));
  assert.ok(keys.indexOf(selectionKey(noteTue)) < keys.indexOf(selectionKey(folderStudy)));

  const expanded = selectionItemsInTree(treeRows(), new Set());
  assert.equal(expanded.some((item) => sameSelectionItem(item, noteGo)), true);
});

test("selectionRange 起点/终点不在可见行里时返回空数组", () => {
  assert.deepEqual(selectionRange(TREE_VISIBLE, folderWork, noteGo), []);
  assert.deepEqual(selectionRange(TREE_VISIBLE, noteMon, noteMon), [noteMon]);
});

test("折叠动作判定：只有焦点行位于将被折叠隐藏的子项里时才交回 DOM 焦点", () => {
  assert.equal(collapseHidesFocus(noteMon, { kind: "folder", path: "工作" }), true);
  assert.equal(collapseHidesFocus(folderMeeting, { kind: "folder", path: "工作" }), true);
  assert.equal(collapseHidesFocus(folderWork, { kind: "folder", path: "工作" }), false);
  assert.equal(collapseHidesFocus(noteRoot, { kind: "folder", path: "工作" }), false);
  // 路径按目录段判断，`工作备份` 不属于 `工作`。
  const backup = noteSelectionItem({ id: "nb", path: "工作备份/一.md" });
  assert.equal(collapseHidesFocus(backup, { kind: "folder", path: "工作" }), false);

  assert.equal(collapseHidesFocus(noteMon, { kind: "all" }), true);
  assert.equal(collapseHidesFocus(folderMeeting, { kind: "all" }), true);
  assert.equal(collapseHidesFocus(folderWork, { kind: "all" }), false);
  assert.equal(collapseHidesFocus(noteRoot, { kind: "all" }), false);
  assert.equal(collapseHidesFocus(null, { kind: "all" }), false);
});

test("折叠隐藏焦点行后，把 DOM 焦点交回可见父文件夹行并加上焦点轮廓标记", () => {
  const store = createSelectionStore();
  store.click(noteMon, TREE_VISIBLE);
  const beforeFocus = store.get().focus;
  store.pruneToVisible([folderWork, folderStudy, noteRoot]);
  const afterFocus = store.get().focus;
  assert.deepEqual(afterFocus, folderWork);

  const focused: string[] = [];
  const attributes: string[] = [];
  const row: FocusableRowElement = {
    focus(options) {
      focused.push(`focus:${options?.preventScroll === true}`);
    },
    setAttribute(name, value) {
      attributes.push(`${name}=${value}`);
    },
  };
  const found: string[] = [];
  const restored = restoreHiddenRowFocus(beforeFocus, afterFocus, true, (item) => {
    found.push(selectionKey(item));
    return item.kind === "folder" ? row : null;
  });

  assert.equal(restored, row);
  assert.deepEqual(found, [selectionKey(folderWork)]);
  assert.deepEqual(focused, ["focus:true"]);
  assert.deepEqual(attributes, ["data-focus-ring=true"]);

  // 没有折叠意图（外部删除/筛选）、焦点没变或没有父文件夹可回时不抢 DOM 焦点。
  const untouched: string[] = [];
  const spy: FocusableRowElement = {
    focus() {
      untouched.push("focus");
    },
    setAttribute() {
      untouched.push("attr");
    },
  };
  const find = (item: SelectionItem) => {
    untouched.push(`find:${item.kind}`);
    return spy;
  };
  assert.equal(restoreHiddenRowFocus(beforeFocus, afterFocus, false, find), null);
  assert.equal(restoreHiddenRowFocus(beforeFocus, beforeFocus, true, find), null);
  assert.equal(restoreHiddenRowFocus(beforeFocus, null, true, find), null);
  assert.equal(restoreHiddenRowFocus(null, afterFocus, true, find), null);
  assert.deepEqual(untouched, []);
});

test("selectionSignature 覆盖选中集合、焦点与锚点：任一项变化都不同，用于异步重取后停下", () => {
  const store = createSelectionStore();
  store.click(folderWork, TREE_VISIBLE);
  const initial = selectionSignature(store.get());

  assert.equal(selectionSignature(store.get()), initial);
  store.setFocus(noteMon);
  const focusChanged = selectionSignature(store.get());
  assert.notEqual(focusChanged, initial);

  store.click(noteMon, TREE_VISIBLE, { ctrl: true });
  const selectedChanged = selectionSignature(store.get());
  assert.notEqual(selectedChanged, focusChanged);
  assert.notEqual(selectedChanged, initial);

  store.clearSelection();
  assert.notEqual(selectionSignature(store.get()), selectedChanged);
  assert.deepEqual(store.get().selected, []);
});

test("可见树行含可信目录枚举的空文件夹：空文件夹可被选中并进入范围选择", () => {
  const rows = [
    { id: "n1", path: "work/meeting/week.md" },
    { id: "n2", path: "root.md" },
  ];
  const visible = selectionItemsInTree(rows, new Set(), ["work", "work/empty", "archive"]);
  const keys = visible.map(selectionKey);
  assert.equal(keys.includes(selectionKey(folderSelectionItem("work/empty"))), true);
  assert.equal(keys.includes(selectionKey(folderSelectionItem("archive"))), true);
  assert.ok(
    keys.indexOf(selectionKey(folderSelectionItem("work/meeting"))) <
      keys.indexOf(selectionKey(noteSelectionItem({ id: "n1", path: "work/meeting/week.md" }))),
  );

  const store = createSelectionStore();
  store.selectAll(visible);
  assert.equal(store.get().selected.length, visible.length);
  store.click(folderSelectionItem("archive"), visible);
  assert.deepEqual(store.get().selected, [folderSelectionItem("archive")]);
});

test("操作后选中最终对象：去重、焦点取第一项、空数组等同清空", () => {
  const store = createSelectionStore();
  const first = folderSelectionItem("归档/工作");
  const second = noteSelectionItem({ id: "n1", path: "归档/工作/周一.md" });
  store.select([first, second, first]);
  assert.deepEqual(store.get(), {
    selected: [first, second],
    focus: first,
    anchor: first,
  });
  store.select([]);
  assert.deepEqual(store.get(), { selected: [], focus: null, anchor: null });
});
