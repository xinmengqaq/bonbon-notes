import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import { bodyReferencesImage } from "../image/url.ts";
import type { Note, NoteRef } from "../../shared/types.ts";
import type { EditorDocumentBlock } from "md-blockkit";
import { countBlocks, createEditorStore, formatStamp, wordCountDirection } from "./store.ts";

function note(overrides: Partial<Note> & { id: string }): Note {
  const { id, ...rest } = overrides;
  return {
    title: id,
    path: rest.path ?? `${id}.md`,
    tags: [],
    body: "",
    mtime: 111,
    ...rest,
  };
}

function ref(id: string, path = `${id}.md`): NoteRef {
  return { path };
}

async function editorWith(notes: Note[]) {
  const cache = createCache(async () => ({ ok: true, data: { gen: 1, notes } }), () => 1);
  await cache.load();
  return createEditorStore(cache, bodyReferencesImage);
}

test("没改过时取指定路径副本正文；改过之后每个目标各存一份", async () => {
  const editor = await editorWith([
    note({ id: "a", body: "甲" }),
    note({ id: "b", body: "乙" }),
  ]);

  assert.equal(editor.bodyOf(ref("a")), "甲");
  editor.setBody(ref("a"), "甲改");
  editor.setBody(ref("b"), "乙改");

  assert.equal(editor.bodyOf(ref("a")), "甲改");
  assert.equal(editor.bodyOf(ref("b")), "乙改");
  assert.equal(editor.bodyOf(ref("没有这篇")), "");
});

test("不同路径的草稿互不覆盖；删一份不影响另一份", async () => {
  const editor = await editorWith([
    note({ id: "same", path: "a.md", body: "a旧" }),
    note({ id: "same", path: "b.md", body: "b旧" }),
  ]);

  editor.setBody(ref("same", "a.md"), "a改");
  editor.setBody(ref("same", "b.md"), "b改");
  assert.equal(editor.bodyOf(ref("same", "a.md")), "a改");
  assert.equal(editor.bodyOf(ref("same", "b.md")), "b改");

  editor.forget(ref("same", "a.md"));
  assert.equal(editor.bodyOf(ref("same", "a.md")), "a旧");
  assert.equal(editor.bodyOf(ref("same", "b.md")), "b改");
});

test("正文变了才通知订阅者", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  let notified = 0;
  const off = editor.subscribe(() => {
    notified += 1;
  });

  editor.setBody(ref("a"), "甲");
  assert.equal(notified, 0);
  editor.setBody(ref("a"), "甲改");
  assert.equal(notified, 1);
  off();
  editor.setBody(ref("a"), "又改");
  assert.equal(notified, 1);
});

test("阅读模式默认编辑；切值通知订阅者，同值不通知", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  let notified = 0;
  const off = editor.subscribe(() => {
    notified += 1;
  });

  assert.equal(editor.mode(), "edit");
  editor.setMode("edit");
  assert.equal(notified, 0);

  editor.setMode("read");
  assert.equal(editor.mode(), "read");
  assert.equal(notified, 1);

  editor.setMode("read");
  assert.equal(notified, 1);

  editor.setMode("edit");
  assert.equal(editor.mode(), "edit");
  assert.equal(notified, 2);
  off();
});

test("forget 丢掉目标草稿：bodyOf 回到指定路径副本正文", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);

  editor.setBody(ref("a"), "甲改");
  assert.equal(editor.bodyOf(ref("a")), "甲改");

  editor.forget(ref("a"));
  assert.equal(editor.bodyOf(ref("a")), "甲");
});

test("rename 显式迁移草稿：保留内容到新路径键，旧键不再有草稿", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  editor.setBody(ref("a"), "甲改");

  editor.rename(ref("a"), ref("a", "改名.md"));
  // 新路径副本尚未载入时仍能通过草稿读到内容。
  assert.equal(editor.bodyOf(ref("a", "改名.md")), "甲改");
  assert.equal(editor.hasDraft(ref("a", "改名.md")), true);
  assert.equal(editor.hasDraft(ref("a")), false);
});

test("hasDraft：只有 setBody 真的改了正文才算有草稿", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);

  assert.equal(editor.hasDraft(ref("a")), false);
  editor.setBody(ref("a"), "甲");
  assert.equal(editor.hasDraft(ref("a")), false);

  editor.setBody(ref("a"), "甲改");
  assert.equal(editor.hasDraft(ref("a")), true);

  editor.forget(ref("a"));
  assert.equal(editor.hasDraft(ref("a")), false);
});

test("bodyOf 按路径取：同路径不再按身份区分，其他路径无草稿时返回空", async () => {
  const editor = await editorWith([note({ id: "old", path: "一.md", body: "旧正文" })]);

  assert.equal(editor.bodyOf({ path: "一.md" }), "旧正文");
  assert.equal(editor.bodyOf({ path: "别的.md" }), "");
});

test("usesImage：任一页签草稿还引用预览地址时保持 true，forget 后才 false", async () => {
  const editor = await editorWith([
    note({ id: "a", body: "甲" }),
    note({ id: "b", body: "乙" }),
  ]);

  assert.equal(editor.usesImage("blob:preview"), false);
  editor.setBody(ref("a"), "![图](blob:preview)");
  editor.setBody(ref("b"), "![图](blob:preview)");
  editor.forget(ref("a"));
  assert.equal(editor.usesImage("blob:preview"), true);
  editor.forget(ref("b"));
  assert.equal(editor.usesImage("blob:preview"), false);
});

test("字数从纯文本块树统计：段落、标题、引用、列表、表格取 text，空白不计", () => {
  const blocks: EditorDocumentBlock[] = [
    { type: "heading", headingLevel: 1, text: "标题" },
    { type: "paragraph", text: "今天 去了\n河边。" },
    { type: "quote", text: "引用" },
    { type: "unordered-list", text: "甲\n乙" },
    { type: "ordered-list", text: "一\n二" },
    { type: "task-list", text: "买菜\n写代码" },
    { type: "table", text: "姓名\t年龄\n张三\t20" },
  ];
  assert.equal(countBlocks(blocks), 28);
});

test("字数跳过代码、图片、分割线；details 的 text 已含摘要与子块，不重复计数", () => {
  const blocks: EditorDocumentBlock[] = [
    { type: "paragraph", text: "正文" },
    { type: "code", text: "const a = 1" },
    { type: "image", text: "图片替代文本" },
    { type: "divider", text: "" },
    {
      type: "details",
      text: "摘要\n正文",
      children: [{ type: "paragraph", text: "正文" }],
    },
  ];
  assert.equal(countBlocks(blocks), 6);
});

test("字数去掉空白后按 Unicode 码点计数", () => {
  assert.equal(countBlocks([{ type: "paragraph", text: "😀 a\u3000b\n\t" }]), 3);
  assert.equal(countBlocks([{ type: "paragraph", text: "  \n\t" }]), 0);
  assert.equal(countBlocks([]), 0);
});

test("字数按纯文本计数：任务列表不再多算 []，字面 Markdown 符号正常计入", () => {
  assert.equal(countBlocks([{ type: "task-list", text: "待办" }]), 2);
  assert.equal(countBlocks([{ type: "paragraph", text: "**粗** *引* _斜_ ~删~ |" }]), 15);
});

test("字数样本：同篇同值不通知，切篇或字数变化才通知", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  let notified = 0;
  const off = editor.subscribe(() => {
    notified += 1;
  });

  assert.equal(editor.wordCount(), null);
  editor.setWordCount({ noteId: "a.md|a", count: 1 });
  assert.deepEqual(editor.wordCount(), { noteId: "a.md|a", count: 1 });
  assert.equal(notified, 1);

  editor.setWordCount({ noteId: "a.md|a", count: 1 });
  assert.equal(notified, 1);

  editor.setWordCount({ noteId: "a.md|a", count: 2 });
  assert.equal(notified, 2);
  editor.setWordCount({ noteId: "b.md|b", count: 2 });
  assert.equal(notified, 3);
  off();
});

test("纸面日期：今年不带年份，往年带；时间本地两位", () => {
  const now = new Date(2026, 11, 13, 12, 0, 0);
  assert.deepEqual(formatStamp(new Date(2026, 11, 3, 9, 5, 0).getTime(), now), {
    day: "12.03",
    time: "09:05",
  });
  assert.deepEqual(formatStamp(new Date(2025, 2, 5, 18, 40, 0).getTime(), now), {
    day: "2025.03.05",
    time: "18:40",
  });
  assert.deepEqual(formatStamp(0, now), { day: "", time: "" });
  assert.deepEqual(formatStamp(Number.NaN, now), { day: "", time: "" });
});

test("字数动效方向：首次与切篇不动，同篇增加向上、减少向下、不变不动", () => {
  const a1 = { noteId: "a", count: 10 };
  assert.equal(wordCountDirection(null, a1), "none");
  assert.equal(wordCountDirection(a1, { noteId: "b", count: 99 }), "none");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 11 }), "up");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 9 }), "down");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 10 }), "none");
});

test("usesImage 只认真实图片引用：普通文本/代码块/注释不算，Markdown/HTML 图片仍算", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  const url = "blob:http://localhost/preview";

  editor.setBody(
    ref("a"),
    [
      `普通文本 ${url}`,
      `\`\`\`md\n![图](${url})\n\`\`\``,
      `行内 \`![图](${url})\` 文本`,
      `<!-- ![图](${url}) -->`,
    ].join("\n\n"),
  );
  assert.equal(editor.usesImage(url), false);

  editor.setBody(ref("a"), `![图](${url})`);
  assert.equal(editor.usesImage(url), true);
  editor.setBody(ref("a"), `<img alt="图" src="${url}">`);
  assert.equal(editor.usesImage(url), true);
});
