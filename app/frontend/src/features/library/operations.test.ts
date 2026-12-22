import assert from "node:assert/strict";
import { test } from "node:test";
import { DELETE_CHANGED_NOTICE } from "./confirmPrompt.ts";
import {
  createLocationFor,
  deletePromptOf,
  libraryOperationsFor,
  mergeDeleteSelection,
} from "./operations.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";

const noteA = noteSelectionItem({ id: "n1", path: "工作/周一会议.md" });
const noteB = noteSelectionItem({ id: "n2", path: "学习/Go.md" });
const noteC = noteSelectionItem({ id: "n3", path: "根.md" });
const folderA = folderSelectionItem("工作");
const folderB = folderSelectionItem("学习");

test("空选择没有可用批量操作", () => {
  assert.deepEqual(libraryOperationsFor([]), {
    folders: 0,
    notes: 0,
    actions: [],
  });
});

test("仅笔记多选提供复制与删除；单篇不算多选；动作文字不带数量", () => {
  const single = libraryOperationsFor([noteA]);
  assert.deepEqual(single.actions, []);

  const two = libraryOperationsFor([noteA, noteB]);
  assert.equal(two.folders, 0);
  assert.equal(two.notes, 2);
  assert.deepEqual(two.actions, [
    { id: "duplicate", label: "复制" },
    { id: "delete", label: "删除" },
  ]);

  const three = libraryOperationsFor([noteA, noteB, noteC]);
  assert.deepEqual(
    three.actions.map((action) => action.label),
    ["复制", "删除"],
  );
});

test("含文件夹或混合选择不提供复制，但多选都提供删除，不静默只处理其中笔记", () => {
  const singleFolder = libraryOperationsFor([folderA]);
  assert.deepEqual(singleFolder.actions, []);

  const foldersOnly = libraryOperationsFor([folderA, folderB]);
  assert.equal(foldersOnly.notes, 0);
  assert.deepEqual(foldersOnly.actions, [{ id: "delete", label: "删除" }]);

  const mixed = libraryOperationsFor([noteA, folderA, noteB]);
  assert.equal(mixed.folders, 1);
  assert.equal(mixed.notes, 2);
  assert.deepEqual(mixed.actions, [{ id: "delete", label: "删除" }]);
});

test("父子选择归并为最上层文件夹：子文件夹与夹内笔记不重复，兄弟文件夹各自保留，目录段判断不按字符串前缀", () => {
  const parent = folderSelectionItem("工作");
  const child = folderSelectionItem("工作/会议记录");
  const grandchildNote = noteSelectionItem({ id: "n1", path: "工作/会议记录/周一.md" });
  const sibling = folderSelectionItem("学习");
  const backupNote = noteSelectionItem({ id: "n2", path: "工作备份/说明.md" });
  const loose = noteSelectionItem({ id: "n3", path: "根.md" });
  const merged = mergeDeleteSelection([
    parent,
    child,
    grandchildNote,
    noteSelectionItem({ id: "n1", path: "工作/会议记录/周一.md" }),
    sibling,
    backupNote,
    loose,
    parent,
  ]);
  assert.deepEqual(merged.folders, ["工作", "学习"]);
  assert.deepEqual(
    merged.notes.map((item) => item.path),
    ["工作备份/说明.md", "根.md"],
  );

  // 兄弟文件夹可以同时保留；目录段判断不把 `工作备份` 当成 `工作` 的子目录。
  assert.deepEqual(
    mergeDeleteSelection([folderSelectionItem("工作"), folderSelectionItem("工作备份")]).folders,
    ["工作", "工作备份"],
  );

  // 只有子文件夹被选中时它照常成为最上层对象。
  const childOnly = mergeDeleteSelection([child, grandchildNote, folderSelectionItem("工作/其它")]);
  assert.deepEqual(childOnly.folders, ["工作/会议记录", "工作/其它"]);
  assert.deepEqual(childOnly.notes, []);
});

test("删除确认文案：单个空文件夹不伪造三类数量，含内容时列出三类数量与移入回收站", () => {
  const empty = deletePromptOf({
    folders: [{ path: "归档", notes: 0, otherFiles: 0, subfolders: 0 }],
    notes: 0,
    changed: false,
  });
  assert.equal(empty.title, "删除「归档」？");
  assert.equal(empty.confirmLabel, "移入回收站");
  assert.match(empty.description, /空文件夹/);
  assert.doesNotMatch(empty.description, /0 篇笔记|0 个其他文件|0 个子文件夹/);
  assert.deepEqual(empty.details, [
    {
      kind: "impact",
      stats: [],
      text: "这是一个空文件夹。",
      icon: "folder",
      tone: "brand",
      footnote: "会移入系统回收站，还能还原。",
    },
  ]);
  assert.equal(empty.description, "这是一个空文件夹。\n会移入系统回收站，还能还原。");

  const filled = deletePromptOf({
    folders: [{ path: "工作/项目资料", notes: 2, otherFiles: 3, subfolders: 0 }],
    notes: 0,
    changed: false,
  });
  assert.equal(filled.title, "删除「工作 / 项目资料」？");
  assert.equal(filled.confirmLabel, "移入回收站");
  assert.match(filled.description, /2 篇笔记/);
  assert.match(filled.description, /3 个其他文件/);
  assert.match(filled.description, /0 个子文件夹/);
  assert.match(filled.description, /所有内容都将移入系统回收站/);
  assert.deepEqual(filled.details, [
    {
      kind: "impact",
      label: "此文件夹包含",
      stats: [
        { value: 2, label: "篇笔记", icon: "note", tone: "info" },
        { value: 3, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 0, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      footnote: "所有内容都将移入系统回收站，还能还原。",
    },
  ]);
  assert.equal(
    filled.description,
    "此文件夹包含：2 篇笔记、3 个其他文件、0 个子文件夹\n所有内容都将移入系统回收站，还能还原。",
  );

  const onlySubfolders = deletePromptOf({
    folders: [{ path: "工作", notes: 0, otherFiles: 0, subfolders: 2 }],
    notes: 0,
    changed: false,
  });
  assert.match(onlySubfolders.description, /0 篇笔记/);
  assert.match(onlySubfolders.description, /0 个其他文件/);
  assert.match(onlySubfolders.description, /2 个子文件夹/);
  assert.doesNotMatch(onlySubfolders.description, /空文件夹/);
  assert.deepEqual(onlySubfolders.details, [
    {
      kind: "impact",
      label: "此文件夹包含",
      stats: [
        { value: 0, label: "篇笔记", icon: "note", tone: "info" },
        { value: 0, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 2, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      footnote: "所有内容都将移入系统回收站，还能还原。",
    },
  ]);
});

test("删除确认文案：文件夹多选与混合选择只给聚合数量，夹内笔记不重复计数，2004 重取带变化提示", () => {
  const multi = deletePromptOf({
    folders: [
      { path: "工作", notes: 2, otherFiles: 1, subfolders: 1 },
      { path: "学习", notes: 1, otherFiles: 0, subfolders: 0 },
    ],
    notes: 0,
    changed: false,
  });
  assert.equal(multi.title, "删除选中的 2 个文件夹？");
  assert.match(multi.description, /3 篇笔记/);
  assert.match(multi.description, /1 个其他文件/);
  assert.match(multi.description, /1 个子文件夹/);
  assert.doesNotMatch(multi.description, /工作|学习/);
  assert.deepEqual(multi.details, [
    {
      kind: "impact",
      label: "这些文件夹共包含",
      stats: [
        { value: 3, label: "篇笔记", icon: "note", tone: "info" },
        { value: 1, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 1, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      footnote: "所有内容都将移入系统回收站，还能还原。",
    },
  ]);

  const mixed = deletePromptOf({
    folders: [{ path: "工作", notes: 2, otherFiles: 1, subfolders: 0 }],
    notes: 3,
    changed: false,
  });
  assert.equal(mixed.title, "删除选中的文件夹和笔记？");
  assert.match(mixed.description, /5 篇笔记/);
  assert.match(mixed.description, /1 个其他文件/);
  assert.match(mixed.description, /0 个子文件夹/);
  assert.doesNotMatch(mixed.description, /工作/);
  assert.deepEqual(mixed.details, [
    {
      kind: "impact",
      label: "共包含",
      stats: [
        { value: 5, label: "篇笔记", icon: "note", tone: "info" },
        { value: 1, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 0, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      footnote: "所有内容都将移入系统回收站，还能还原。",
    },
  ]);

  const changed = deletePromptOf({
    folders: [{ path: "工作", notes: 1, otherFiles: 0, subfolders: 0 }],
    notes: 0,
    changed: true,
  });
  assert.match(changed.description, /内容发生了变化/);
  assert.match(changed.description, /1 篇笔记/);
  assert.equal(changed.confirmLabel, "移入回收站");
  assert.deepEqual(changed.details, [
    { kind: "notice", text: DELETE_CHANGED_NOTICE, tone: "warn" },
    {
      kind: "impact",
      label: "此文件夹包含",
      stats: [
        { value: 1, label: "篇笔记", icon: "note", tone: "info" },
        { value: 0, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 0, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      footnote: "所有内容都将移入系统回收站，还能还原。",
    },
  ]);
  assert.ok(changed.description.startsWith(DELETE_CHANGED_NOTICE));

  const allEmpty = deletePromptOf({
    folders: [
      { path: "空一", notes: 0, otherFiles: 0, subfolders: 0 },
      { path: "空二", notes: 0, otherFiles: 0, subfolders: 0 },
    ],
    notes: 0,
    changed: false,
  });
  assert.equal(allEmpty.title, "删除选中的 2 个文件夹？");
  assert.match(allEmpty.description, /都是空的/);
  assert.doesNotMatch(allEmpty.description, /\d/);
  assert.deepEqual(allEmpty.details, [
    {
      kind: "impact",
      stats: [],
      text: "这些文件夹都是空的。",
      icon: "folder",
      tone: "brand",
      footnote: "会移入系统回收站，还能还原。",
    },
  ]);
});

test("同一 id 不同路径算两篇独立笔记", () => {
  const copyA = noteSelectionItem({ id: "same", path: "a.md" });
  const copyB = noteSelectionItem({ id: "same", path: "b.md" });
  const ops = libraryOperationsFor([copyA, copyB]);
  assert.equal(ops.notes, 2);
  assert.deepEqual(
    ops.actions.map((action) => `${action.id}:${action.label}`),
    ["duplicate:复制", "delete:删除"],
  );
});

test("创建位置：未选中 → 根目录；单个文件夹 → 其内部；单篇笔记 → 所在目录", () => {
  assert.deepEqual(createLocationFor([]), { kind: "resolved", dir: "" });
  assert.deepEqual(createLocationFor([folderSelectionItem("工作")]), {
    kind: "resolved",
    dir: "工作",
  });
  assert.deepEqual(createLocationFor([folderSelectionItem("工作/会议记录")]), {
    kind: "resolved",
    dir: "工作/会议记录",
  });
  assert.deepEqual(createLocationFor([noteSelectionItem({ id: "n1", path: "根.md" })]), {
    kind: "resolved",
    dir: "",
  });
  assert.deepEqual(createLocationFor([noteA]), { kind: "resolved", dir: "工作" });
  assert.deepEqual(createLocationFor([noteSelectionItem({ id: "n4", path: "工作/会议记录/周会.md" })]), {
    kind: "resolved",
    dir: "工作/会议记录",
  });
});

test("创建位置：同目录多选笔记 → 共同目录；跨目录多选 → 必须明确选择", () => {
  const sameDirA = noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" });
  const sameDirB = noteSelectionItem({ id: "n2", path: "工作/会议/周二.md" });
  assert.deepEqual(createLocationFor([sameDirA, sameDirB]), {
    kind: "resolved",
    dir: "工作/会议",
  });

  const rootA = noteSelectionItem({ id: "n3", path: "一.md" });
  const rootB = noteSelectionItem({ id: "n4", path: "二.md" });
  assert.deepEqual(createLocationFor([rootA, rootB]), { kind: "resolved", dir: "" });

  assert.deepEqual(createLocationFor([noteA, noteB]), { kind: "choose" });
  assert.deepEqual(createLocationFor([rootA, noteA]), { kind: "choose" });
});

test("创建位置：含文件夹的多选或混合选择不猜目录", () => {
  assert.deepEqual(createLocationFor([folderA, folderB]), { kind: "choose" });
  assert.deepEqual(createLocationFor([folderSelectionItem("工作"), folderSelectionItem("工作/会议")]), {
    kind: "choose",
  });
  assert.deepEqual(createLocationFor([folderA, noteA]), { kind: "choose" });
  assert.deepEqual(createLocationFor([folderA, noteSelectionItem({ id: "n1", path: "工作/周一.md" })]), {
    kind: "choose",
  });
});
