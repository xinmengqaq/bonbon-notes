import assert from "node:assert/strict";
import { test } from "node:test";
import { matchCommands, matchNotes, paletteRows } from "./commands.ts";
import type { PaletteCommand, PaletteNote } from "./commands.ts";

const commands: PaletteCommand[] = [
  { id: "new-note", label: "新建笔记", category: "笔记", keywords: ["写一页", "create"] },
  { id: "save", label: "保存当前笔记", category: "笔记", keywords: ["保存", "save"] },
  { id: "edit", label: "编辑", category: "当前笔记", keywords: ["修改", "标题"] },
  { id: "open-settings", label: "打开设置", category: "应用", keywords: ["主题", "工作区"] },
];

const notes: PaletteNote[] = [
  { path: "a.md", title: "雪山" },
  { path: "b.md", title: "去雪山旅行" },
  { path: "c.md", title: "雪山之巅" },
];

test("空查询列出全部命令并保持登记顺序，不列笔记", () => {
  assert.deepEqual(
    matchCommands(commands, "  ").map((command) => command.id),
    ["new-note", "save", "edit", "open-settings"],
  );
  assert.deepEqual(matchNotes(notes, ""), []);
  assert.deepEqual(
    paletteRows(commands, notes, "").map((row) => row.key),
    commands.map((command) => `command:${command.id}`),
  );
});

test("命令匹配命令名、分类与关键词，大小写不敏感且每个词都要命中", () => {
  assert.deepEqual(
    matchCommands(commands, "CREATE").map((command) => command.id),
    ["new-note"],
  );
  assert.deepEqual(
    matchCommands(commands, "应用").map((command) => command.id),
    ["open-settings"],
  );
  assert.deepEqual(
    matchCommands(commands, "笔记 修改").map((command) => command.id),
    ["edit"],
  );
  assert.deepEqual(matchCommands(commands, "笔记 不存在"), []);
});

test("命令名完全匹配/前缀/包含优先于分类或关键词命中，同分保持登记顺序", () => {
  const set: PaletteCommand[] = [
    { id: "keyword", label: "保存当前笔记", category: "笔记", keywords: ["设置"] },
    { id: "category", label: "打开选项", category: "设置" },
    { id: "contains", label: "打开设置面板", category: "应用" },
    { id: "prefix", label: "设置入口", category: "应用" },
    { id: "exact", label: "设置", category: "应用" },
    { id: "tie-a", label: "设置甲", category: "应用" },
    { id: "tie-b", label: "设置乙", category: "应用" },
  ];
  assert.deepEqual(
    matchCommands(set, "设置").map((command) => command.id),
    ["exact", "prefix", "tie-a", "tie-b", "contains", "category", "keyword"],
  );
});

test("笔记只在有查询词时匹配标题，完全/前缀/包含依次优先，同分保留原顺序", () => {
  assert.deepEqual(
    matchNotes(notes, "雪山").map((note) => note.path),
    ["a.md", "c.md", "b.md"],
  );
  assert.deepEqual(matchNotes(notes, "  "), []);
  assert.deepEqual(matchNotes(notes, "不存在"), []);
});

test("面板结果命令在前、笔记在后，并带稳定 key 与分类", () => {
  const settingNotes: PaletteNote[] = [
    { path: "d.md", title: "设置" },
    { path: "e.md", title: "旧设置" },
  ];
  const rows = paletteRows(commands, settingNotes, "设置");
  assert.deepEqual(
    rows.map((row) => row.key),
    ["command:open-settings", "note:d.md", "note:e.md"],
  );
  // 命令里只有「打开设置」命中；笔记按标题完全/包含排序。
  assert.equal(rows[0]?.kind, "command");
  assert.equal(rows[0]?.id, "open-settings");
  assert.equal(rows[0]?.category, "应用");
  assert.equal(rows[1]?.kind, "note");
  assert.equal(rows[1]?.category, "打开笔记");
  const multi = paletteRows(commands, notes, "笔记 雪山");
  assert.equal(multi.some((row) => row.kind === "command"), false);
});
