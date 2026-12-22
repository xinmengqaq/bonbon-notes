import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clipboardAvailable,
  clipboardCutAvailable,
  clipboardSettledCut,
  createClipboardStore,
  normalizeClipboardItems,
  pasteTargetFor,
} from "./clipboard.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";

test("复制只缓存选择快照与代际，不写盘；粘贴可用性随库代际核对", () => {
  const store = createClipboardStore();
  let notified = 0;
  const unsubscribe = store.subscribe(() => {
    notified += 1;
  });
  assert.equal(clipboardAvailable(store.get(), 1), false);
  assert.equal(store.copy(0, [noteSelectionItem({ id: "n1", path: "一.md" })]), 0);
  assert.equal(store.copy(1, []), 0);
  assert.equal(notified, 0);

  const items = [
    noteSelectionItem({ id: "n1", path: "工作/周一.md" }),
    noteSelectionItem({ id: "n2", path: "学习/Go.md" }),
  ];
  assert.equal(store.copy(1, items), 2);
  assert.equal(notified, 1);
  assert.deepEqual(store.get(), { gen: 1, items, op: "copy", revision: 1 });
  assert.equal(clipboardAvailable(store.get(), 1), true);
  assert.equal(clipboardAvailable(store.get(), 2), false);
  assert.equal(clipboardCutAvailable(store.get(), 1), false);

  // 再次复制替换内容并递增 revision，异步粘贴据此识别剪贴板已被换过。
  assert.equal(store.copy(1, [folderSelectionItem("工作")]), 1);
  assert.deepEqual(store.get().items, [folderSelectionItem("工作")]);
  assert.equal(store.get().op, "copy");
  assert.equal(store.get().revision, 2);
  assert.equal(notified, 2);

  store.clear();
  assert.equal(store.get().gen, 0);
  assert.deepEqual(store.get().items, []);
  assert.equal(store.get().op, "copy");
  assert.equal(store.get().revision, 3);
  assert.equal(clipboardAvailable(store.get(), 1), false);
  store.clear();
  assert.equal(notified, 3);
  unsubscribe();
});

test("剪切缓存归并后的快照并带 cut 操作类型；换回复制替换操作类型与修订号", () => {
  const store = createClipboardStore();
  const parent = folderSelectionItem("工作");
  const childNote = noteSelectionItem({ id: "n1", path: "工作/周一.md" });
  const rootNote = noteSelectionItem({ id: "n2", path: "根.md" });

  assert.equal(store.cut(0, [parent]), 0);
  assert.equal(store.cut(1, []), 0);
  assert.deepEqual(store.get(), { gen: 0, items: [], op: "copy", revision: 0 });

  assert.equal(store.cut(1, [childNote, parent, rootNote]), 2);
  assert.deepEqual(store.get(), {
    gen: 1,
    items: [parent, rootNote],
    op: "cut",
    revision: 1,
  });
  assert.equal(clipboardAvailable(store.get(), 1), true);
  assert.equal(clipboardCutAvailable(store.get(), 1), true);
  assert.equal(clipboardCutAvailable(store.get(), 2), false);
  assert.equal(clipboardSettledCut(store.get(), 1, 1), true);
  assert.equal(clipboardSettledCut(store.get(), 1, 2), false);
  assert.equal(clipboardSettledCut(store.get(), 2, 1), false);

  // 复制替换剪切后不再有待移动状态，旧修订号不再能清空新剪贴板。
  assert.equal(store.copy(1, [parent]), 1);
  assert.equal(store.get().op, "copy");
  assert.equal(store.get().revision, 2);
  assert.equal(clipboardCutAvailable(store.get(), 1), false);
  assert.equal(clipboardSettledCut(store.get(), 1, 1), false);
  assert.equal(clipboardSettledCut(store.get(), 1, 2), false);

  assert.equal(store.cut(1, [rootNote]), 1);
  assert.equal(store.get().op, "cut");
  assert.equal(store.get().revision, 3);
  assert.equal(clipboardSettledCut(store.get(), 1, 3), true);
});

test("拖拽移动后只从剪切剪贴板移除已移动项；部分剩余保留，全部移除才清空", () => {
  const store = createClipboardStore();
  const folder = folderSelectionItem("工作");
  const noteA = noteSelectionItem({ id: "n1", path: "根A.md" });
  const noteB = noteSelectionItem({ id: "n2", path: "根B.md" });
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  store.cut(1, [folder, noteA, noteB]);
  assert.equal(store.get().revision, 1);

  // 代际不符、未知对象与复制剪贴板都不改变内容。
  store.forgetCut(2, [noteA]);
  store.forgetCut(1, [folderSelectionItem("不存在")]);
  assert.equal(store.get().items.length, 3);
  assert.equal(store.get().revision, 1);

  store.forgetCut(1, [noteA]);
  assert.deepEqual(store.get(), {
    gen: 1,
    items: [folder, noteB],
    op: "cut",
    revision: 2,
  });

  store.copy(1, [noteA]);
  store.forgetCut(1, [noteA]);
  assert.deepEqual(store.get().items, [noteA]);
  assert.equal(store.get().op, "copy");

  store.cut(1, [folder, noteB]);
  store.forgetCut(1, [folder, noteB]);
  assert.equal(store.get().gen, 0);
  assert.deepEqual(store.get().items, []);
  assert.equal(store.get().op, "copy");
  assert.equal(clipboardCutAvailable(store.get(), 1), false);
  assert.equal(notified, 5);
});

test("归并父子并去重且保留原顺序；兄弟文件夹与夹外笔记各自保留", () => {
  const parent = folderSelectionItem("工作");
  const childFolder = folderSelectionItem("工作/会议");
  const childNote = noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" });
  const sibling = folderSelectionItem("工作备份");
  const loose = noteSelectionItem({ id: "n2", path: "根.md" });
  const normalized = normalizeClipboardItems([
    childNote,
    parent,
    childFolder,
    sibling,
    loose,
    parent,
    loose,
  ]);
  assert.deepEqual(normalized, [parent, sibling, loose]);
  assert.deepEqual(normalizeClipboardItems([]), []);
  const store = createClipboardStore();
  assert.equal(store.copy(1, [parent, childNote]), 1);
  assert.deepEqual(store.get().items, [parent]);
  assert.equal(store.cut(1, [parent, childNote]), 1);
  assert.deepEqual(store.get().items, [parent]);
});

test("粘贴目标：文件夹自身、笔记所在目录或根目录；等待粘贴期间剪贴板替换会使旧快照失效", () => {
  assert.equal(pasteTargetFor(null), "");
  assert.equal(pasteTargetFor(folderSelectionItem("工作/会议")), "工作/会议");
  assert.equal(pasteTargetFor(noteSelectionItem({ id: "n1", path: "根.md" })), "");
  assert.equal(pasteTargetFor(noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" })), "工作/会议");
});
