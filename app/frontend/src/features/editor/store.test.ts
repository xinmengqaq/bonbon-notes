import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import { bodyReferencesImage } from "../image/url.ts";
import type { Note, NoteRef } from "../../shared/types.ts";
import { countChars, createEditorStore, formatStamp, wordCountDirection } from "./store.ts";

function note(overrides: Partial<Note> & { id: string }): Note {
  return {
    title: overrides.id,
    path: `${overrides.id}.md`,
    tags: [],
    body: "",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function ref(id: string, path = `${id}.md`): NoteRef {
  return { id, path };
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

test("同 id 不同路径的草稿互不覆盖；删一份不影响另一份", async () => {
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

test("bodyOf 不走 id 回退：路径换了身份且没有草稿时返回空", async () => {
  const editor = await editorWith([note({ id: "old", path: "一.md", body: "旧身份" })]);

  assert.equal(editor.bodyOf(ref("old", "一.md")), "旧身份");
  assert.equal(editor.bodyOf(ref("new", "一.md")), "");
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
