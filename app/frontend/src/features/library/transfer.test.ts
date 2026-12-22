import assert from "node:assert/strict";
import { test } from "node:test";
import type { NoteTarget, PrecheckItemsData } from "../../shared/types.ts";
import { SHORT_CHANGED_NOTICE, TRANSFER_CHANGED_NOTICE } from "./confirmPrompt.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";
import {
  alreadyAtDestinationMessage,
  precheckProblemsOf,
  transferDoneMessage,
  transferFailureTitle,
  transferPromptOf,
  transferTargetsOf,
} from "./transfer.ts";

test("预检问题汇总：冲突、各对象 unresolved 与外部引用方", () => {
  const data: PrecheckItemsData = {
    items: [
      { kind: "note", id: "n1", path: "a.md", target: "b/a.md", notes: 1, unresolved: ["a.md"] },
      { kind: "folder", path: "f", target: "b/f", notes: 2, fingerprint: "fp", unresolved: ["f/2.md"] },
    ],
    conflicts: ["b/a.md"],
    referencedBy: ["other.md"],
  };
  assert.deepEqual(precheckProblemsOf(data), {
    conflicts: ["b/a.md"],
    unresolved: ["a.md", "f/2.md"],
    referencedBy: ["other.md"],
  });
});

test("单篇笔记复制确认：目标位置、自动编号后的保存名与标题", () => {
  const precheck: PrecheckItemsData = {
    items: [{ kind: "note", id: "n1", path: "工作/笔记.md", target: "归档/笔记.md", notes: 1 }],
  };
  const prompt = transferPromptOf({ op: "copy", dest: "归档", precheck, changed: false });
  assert.equal(prompt.title, "复制《笔记》？");
  assert.equal(prompt.confirmLabel, "复制");
  assert.match(prompt.description, /目标位置：归档/);
  assert.doesNotMatch(prompt.description, /新名称/);
  assert.doesNotMatch(prompt.description, /0 个其他文件/);
  assert.deepEqual(prompt.details, [
    {
      kind: "flow",
      from: { icon: "note", tone: "info", title: "笔记", subtitle: "工作" },
      to: { icon: "folder", tone: "brand", title: "归档", segments: ["归档"] },
    },
  ]);
  assert.equal(prompt.description, "目标位置：归档");

  const numbered: PrecheckItemsData = {
    items: [{ kind: "note", id: "n1", path: "工作/笔记.md", target: "归档/笔记 (2).md", notes: 1 }],
  };
  const numberedPrompt = transferPromptOf({
    op: "copy",
    dest: "归档",
    precheck: numbered,
    changed: false,
  });
  assert.match(numberedPrompt.description, /目标位置：归档/);
  assert.match(numberedPrompt.description, /新名称：笔记 \(2\)\.md/);
  assert.deepEqual(numberedPrompt.details, [
    {
      kind: "flow",
      from: { icon: "note", tone: "info", title: "笔记", subtitle: "工作" },
      to: { icon: "folder", tone: "brand", title: "归档", segments: ["归档"] },
      result: { label: "新名称", items: [{ icon: "note", text: "笔记 (2).md" }] },
    },
  ]);
  assert.equal(numberedPrompt.description, "目标位置：归档\n新名称：笔记 (2).md");

  const rootCopy = transferPromptOf({
    op: "copy",
    dest: "",
    precheck: numbered,
    changed: false,
  });
  assert.match(rootCopy.description, /目标位置：工作区根目录/);
  assert.deepEqual(rootCopy.details[0], {
    kind: "flow",
    from: { icon: "note", tone: "info", title: "笔记", subtitle: "工作" },
    to: { icon: "folder", tone: "brand", title: "工作区根目录", segments: ["工作区根目录"] },
    result: { label: "新名称", items: [{ icon: "note", text: "笔记 (2).md" }] },
  });
});

test("单个文件夹确认：三类数量、空文件夹不伪造 0、目标位置与变化提示", () => {
  const filled: PrecheckItemsData = {
    items: [
      {
        kind: "folder",
        path: "工作/项目资料",
        target: "归档/项目资料",
        notes: 2,
        otherFiles: 3,
        subfolders: 1,
        fingerprint: "fp",
      },
    ],
  };
  const move = transferPromptOf({ op: "move", dest: "归档", precheck: filled, changed: false });
  assert.equal(move.title, "移动「工作 / 项目资料」？");
  assert.equal(move.confirmLabel, "移动");
  assert.match(move.description, /目标位置：归档/);
  assert.match(move.description, /2 篇笔记/);
  assert.match(move.description, /3 个其他文件/);
  assert.match(move.description, /1 个子文件夹/);
  assert.match(move.description, /连同内部内容一起移动/);
  assert.doesNotMatch(move.description, /发生了变化/);
  assert.deepEqual(move.details, [
    {
      kind: "flow",
      from: { icon: "folder", tone: "brand", title: "项目资料", subtitle: "工作" },
      to: { icon: "folder", tone: "brand", title: "归档", segments: ["归档"] },
    },
    {
      kind: "impact",
      label: "此文件夹包含",
      stats: [
        { value: 2, label: "篇笔记", icon: "note", tone: "info" },
        { value: 3, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 1, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      readable: "文件夹会连同内部内容一起移动。",
    },
  ]);
  assert.equal(
    move.description,
    "目标位置：归档\n此文件夹包含：2 篇笔记、3 个其他文件、1 个子文件夹\n文件夹会连同内部内容一起移动。",
  );

  const empty: PrecheckItemsData = {
    items: [
      {
        kind: "folder",
        path: "空",
        target: "归档/空",
        notes: 0,
        fingerprint: "fp",
      },
    ],
  };
  const emptyPrompt = transferPromptOf({ op: "copy", dest: "归档", precheck: empty, changed: false });
  assert.match(emptyPrompt.description, /这是一个空文件夹。/);
  assert.doesNotMatch(emptyPrompt.description, /0 篇笔记|0 个其他文件|0 个子文件夹/);
  assert.deepEqual(emptyPrompt.details, [
    {
      kind: "flow",
      from: { icon: "folder", tone: "brand", title: "空", subtitle: "工作区根目录" },
      to: { icon: "folder", tone: "brand", title: "归档", segments: ["归档"] },
    },
    {
      kind: "impact",
      stats: [],
      empty: { icon: "folder", tone: "brand", label: "空文件夹" },
      readable: "这是一个空文件夹。文件夹会连同内部内容一起复制。",
    },
  ]);
  assert.equal(
    emptyPrompt.description,
    "目标位置：归档\n这是一个空文件夹。文件夹会连同内部内容一起复制。",
  );

  const changed = transferPromptOf({
    op: "move",
    dest: "归档",
    precheck: filled,
    changed: true,
  });
  assert.match(changed.description, /^确认时有内容发生了变化/);
  assert.match(changed.description, /最新内容/);
  assert.deepEqual(changed.details[0], {
    kind: "notice",
    text: SHORT_CHANGED_NOTICE,
    tone: "warn",
    readable: TRANSFER_CHANGED_NOTICE,
  });
  assert.ok(changed.description.startsWith(TRANSFER_CHANGED_NOTICE));
});

test("多选与混合确认：显示归并后的数量、无需移动项，不给菜单式动作数字", () => {
  const precheck: PrecheckItemsData = {
    items: [
      {
        kind: "folder",
        path: "工作",
        target: "归档/工作",
        notes: 2,
        otherFiles: 1,
        subfolders: 0,
        fingerprint: "fp",
      },
      { kind: "note", id: "n1", path: "学习/Go.md", target: "归档/Go.md", notes: 1 },
      { kind: "note", id: "n2", path: "归档/已在.md", target: "归档/已在.md", notes: 1, noop: true },
    ],
  };
  const prompt = transferPromptOf({ op: "move", dest: "归档", precheck, changed: false });
  assert.equal(prompt.title, "移动选中的 3 项？");
  assert.match(prompt.description, /目标位置：归档/);
  // 文件夹 2 + 顶层笔记 2；无需移动的笔记已计入合计。
  assert.match(prompt.description, /共包含：4 篇笔记、1 个其他文件、0 个子文件夹/);
  assert.match(prompt.description, /已在目标位置，不会移动：归档\/已在\.md/);
  assert.deepEqual(prompt.details, [
    {
      kind: "flow",
      from: {
        icon: "folder",
        tone: "brand",
        extraIcons: [{ name: "note", tone: "info" }],
        title: "3 项",
      },
      to: { icon: "folder", tone: "brand", title: "归档", segments: ["归档"] },
    },
    {
      kind: "impact",
      label: "共包含",
      stats: [
        { value: 4, label: "篇笔记", icon: "note", tone: "info" },
        { value: 1, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 0, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      readable: "文件夹会连同内部内容一起移动。",
    },
    {
      kind: "list",
      label: "已在目标位置，不会移动",
      items: [{ icon: "note", text: "归档/已在.md" }],
    },
  ]);
  assert.equal(
    prompt.description,
    "目标位置：归档\n共包含：4 篇笔记、1 个其他文件、0 个子文件夹\n文件夹会连同内部内容一起移动。\n已在目标位置，不会移动：归档/已在.md",
  );

  const notesOnly: PrecheckItemsData = {
    items: [
      { kind: "note", id: "n1", path: "a.md", target: "b/a.md", notes: 1 },
      { kind: "note", id: "n2", path: "c.md", target: "b/c.md", notes: 1 },
    ],
  };
  const notesPrompt = transferPromptOf({ op: "copy", dest: "b", precheck: notesOnly, changed: false });
  assert.equal(notesPrompt.title, "复制选中的 2 项？");
  assert.match(notesPrompt.description, /共 2 篇笔记/);
  assert.doesNotMatch(notesPrompt.description, /其他文件/);
  assert.deepEqual(notesPrompt.details, [
    {
      kind: "flow",
      from: { icon: "note", tone: "info", title: "2 篇笔记" },
      to: { icon: "folder", tone: "brand", title: "b", segments: ["b"] },
    },
    {
      kind: "impact",
      stats: [{ value: 2, label: "篇笔记", icon: "note", tone: "info" }],
    },
  ]);
  assert.equal(notesPrompt.description, "目标位置：b\n共 2 篇笔记");
});

test("同目录复制确认：目标位置与原目录一致，自动编号名称用徽标呈现", () => {
  const precheck: PrecheckItemsData = {
    items: [
      { kind: "note", id: "n1", path: "工作/笔记.md", target: "工作/笔记 (2).md", notes: 1 },
    ],
  };
  const prompt = transferPromptOf({ op: "copy", dest: "工作", precheck, changed: false });
  assert.equal(prompt.title, "复制《笔记》？");
  assert.deepEqual(prompt.details, [
    {
      kind: "flow",
      from: { icon: "note", tone: "info", title: "笔记", subtitle: "工作" },
      to: { icon: "folder", tone: "brand", title: "工作", segments: ["工作"] },
      result: { label: "新名称", items: [{ icon: "note", text: "笔记 (2).md" }] },
    },
  ]);
  assert.equal(prompt.description, "目标位置：工作\n新名称：笔记 (2).md");
});

test("复制文件夹自动编号与长路径：徽标保留新名称，长路径完整交给展示层换行", () => {
  const longName = "很长的项目资料文件夹名称".repeat(4);
  const longDest = "归档/年度项目/客户资料/最终版本/交付记录";
  const precheck: PrecheckItemsData = {
    items: [
      {
        kind: "folder",
        path: `工作/${longName}`,
        target: `${longDest}/${longName} (2)`,
        notes: 2,
        otherFiles: 1,
        subfolders: 0,
        fingerprint: "fp",
      },
    ],
  };
  const prompt = transferPromptOf({ op: "copy", dest: longDest, precheck, changed: false });
  assert.deepEqual(prompt.details, [
    {
      kind: "flow",
      from: { icon: "folder", tone: "brand", title: longName, subtitle: "工作" },
      to: {
        icon: "folder",
        tone: "brand",
        title: "归档 / 年度项目 / 客户资料 / 最终版本 / 交付记录",
        segments: ["归档", "年度项目", "客户资料", "最终版本", "交付记录"],
      },
      result: { label: "新名称", items: [{ icon: "folder", text: `${longName} (2)` }] },
    },
    {
      kind: "impact",
      label: "此文件夹包含",
      stats: [
        { value: 2, label: "篇笔记", icon: "note", tone: "info" },
        { value: 1, label: "个其他文件", icon: "file", tone: "neutral" },
        { value: 0, label: "个子文件夹", icon: "folder", tone: "brand" },
      ],
      readable: "文件夹会连同内部内容一起复制。",
    },
  ]);
  assert.match(prompt.description, /目标位置：归档 \/ 年度项目 \/ 客户资料 \/ 最终版本 \/ 交付记录/);
  assert.ok(prompt.description.includes(`新名称：${longName} (2)`));
});

test("完成提示、已在目标位置提示与失败标题不夸大", () => {
  assert.equal(transferDoneMessage("move", 1, "工作/会议"), "已移动到「工作 / 会议」");
  assert.equal(transferDoneMessage("copy", 1, ""), "已复制到「工作区根目录」");
  assert.equal(transferDoneMessage("move", 3, "归档"), "已移动 3 项到「归档」");
  assert.equal(transferDoneMessage("copy", 2, "归档"), "已复制 2 项到「归档」");
  assert.equal(alreadyAtDestinationMessage("归档"), "选中的对象已经在「归档」");

  assert.equal(
    transferFailureTitle("move", [{ kind: "folder", path: "工作/项目" }]),
    "没能移动「工作 / 项目」",
  );
  assert.equal(
    transferFailureTitle("copy", [{ kind: "note", path: "工作/笔记.md" }]),
    "没能复制《笔记》",
  );
  assert.equal(
    transferFailureTitle("move", [
      { kind: "note", path: "a.md" },
      { kind: "folder", path: "b" },
    ]),
    "没能移动选中的对象",
  );
});

test("预检目标归并父子选择与重复笔记，缺失笔记单独报告", () => {
  const called: string[] = [];
  const resolve = (item: { id: string; path: string }): NoteTarget | null => {
    called.push(item.path);
    if (item.path === "学习/丢失.md") {
      return null;
    }
    return { id: item.id, path: item.path, baseMtime: 123 };
  };
  const result = transferTargetsOf(
    [
      folderSelectionItem("工作"),
      folderSelectionItem("工作/会议"),
      noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" }),
      noteSelectionItem({ id: "n2", path: "学习/Go.md" }),
      noteSelectionItem({ id: "n2", path: "学习/Go.md" }),
    ],
    resolve,
  );
  assert.deepEqual(result.merged.folders, ["工作"]);
  assert.deepEqual(result.targets, [
    { kind: "folder", path: "工作" },
    { id: "n2", path: "学习/Go.md", baseMtime: 123 },
  ]);
  assert.equal(result.missing, null);
  assert.deepEqual(called, ["学习/Go.md"]);

  const missing = transferTargetsOf(
    [noteSelectionItem({ id: "n1", path: "学习/丢失.md" })],
    resolve,
  );
  assert.deepEqual(missing.missing, noteSelectionItem({ id: "n1", path: "学习/丢失.md" }));
  assert.deepEqual(missing.targets, []);
});
