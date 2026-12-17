import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import type { Note } from "../../shared/types.ts";
import { countChars, createEditorStore, formatStamp, wordCountDirection } from "./store.ts";

function note(overrides: Partial<Note> & { id: string }): Note {
  return {
    title: overrides.id,
    path: `${overrides.id}.md`,
    tags: [],
    body: "",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 0,
    ...overrides,
  };
}

async function editorWith(notes: Note[]) {
  const cache = createCache(async () => ({ ok: true, data: notes }));
  await cache.load();
  return createEditorStore(cache);
}

test("没改过时取副本正文；改过之后每篇各存一份", async () => {
  const editor = await editorWith([
    note({ id: "a", body: "甲" }),
    note({ id: "b", body: "乙" }),
  ]);

  assert.equal(editor.bodyOf("a"), "甲");
  editor.setBody("a", "甲改");
  editor.setBody("b", "乙改");

  assert.equal(editor.bodyOf("a"), "甲改");
  assert.equal(editor.bodyOf("b"), "乙改");
  assert.equal(editor.bodyOf("没有这篇"), "");
});

test("正文变了才通知订阅者", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);
  let notified = 0;
  const off = editor.subscribe(() => {
    notified += 1;
  });

  editor.setBody("a", "甲");
  assert.equal(notified, 0);
  editor.setBody("a", "甲改");
  assert.equal(notified, 1);
  off();
  editor.setBody("a", "又改");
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

test("forget 丢掉草稿：bodyOf 回到副本正文", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);

  editor.setBody("a", "甲改");
  assert.equal(editor.bodyOf("a"), "甲改");

  editor.forget("a");
  assert.equal(editor.bodyOf("a"), "甲");
});

test("hasDraft：只有 setBody 真的改了正文才算有草稿", async () => {
  const editor = await editorWith([note({ id: "a", body: "甲" })]);

  assert.equal(editor.hasDraft("a"), false);
  editor.setBody("a", "甲");
  assert.equal(editor.hasDraft("a"), false);

  editor.setBody("a", "甲改");
  assert.equal(editor.hasDraft("a"), true);

  editor.forget("a");
  assert.equal(editor.hasDraft("a"), false);
});

test("usesImage：任一页签草稿还引用预览地址时保持 true，forget 后才 false", async () => {
  const editor = await editorWith([
    note({ id: "a", body: "甲" }),
    note({ id: "b", body: "乙" }),
  ]);

  assert.equal(editor.usesImage("blob:preview"), false);
  editor.setBody("a", "![图](blob:preview)");
  editor.setBody("b", "![图](blob:preview)");
  editor.forget("a");
  assert.equal(editor.usesImage("blob:preview"), true);
  editor.forget("b");
  assert.equal(editor.usesImage("blob:preview"), false);
});

test("字数去掉 Markdown 记号和空白", () => {
  assert.equal(countChars("# 标题\n\n**今天** 去了河边。"), 9);
  assert.equal(countChars("```js\nconst a = 1\n```\n正文"), 2);
  assert.equal(countChars("![图](media/a.webp)"), 0);
  assert.equal(countChars(""), 0);
});

test("纸面日期：今年不带年份，往年带；时间本地两位", () => {
  const now = new Date(2026, 11, 13, 12, 0, 0);
  assert.deepEqual(formatStamp(new Date(2026, 11, 3, 9, 5, 0).toISOString(), now), {
    day: "12.03",
    time: "09:05",
  });
  assert.deepEqual(formatStamp(new Date(2025, 2, 5, 18, 40, 0).toISOString(), now), {
    day: "2025.03.05",
    time: "18:40",
  });
  assert.deepEqual(formatStamp("坏时间", now), { day: "", time: "" });
});

test("字数动效方向：首次与切篇不动，同篇增加向上、减少向下、不变不动", () => {
  const a1 = { noteId: "a", count: 10 };
  assert.equal(wordCountDirection(null, a1), "none");
  assert.equal(wordCountDirection(a1, { noteId: "b", count: 99 }), "none");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 11 }), "up");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 9 }), "down");
  assert.equal(wordCountDirection(a1, { noteId: "a", count: 10 }), "none");
});
