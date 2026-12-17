import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import type { Note } from "../../shared/types.ts";
import { buildRows, createLibraryStore, excerptOf, formatDay, noteMenuAction } from "./store.ts";

const NOW = new Date(2026, 11, 20, 12, 0, 0);

function note(overrides: Partial<Note> & { path: string }): Note {
  return {
    id: `id-${overrides.path}`,
    title: overrides.path.replace(/\.md$/, ""),
    tags: [],
    body: "",
    created: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
    updated: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
    mtime: 0,
    ...overrides,
  };
}

test("原生右键菜单只认三个页面动作，空串和未知值都不触发", () => {
  assert.equal(noteMenuAction("edit"), "edit");
  assert.equal(noteMenuAction("duplicate"), "duplicate");
  assert.equal(noteMenuAction("delete"), "delete");
  assert.equal(noteMenuAction(""), null);
  assert.equal(noteMenuAction("show"), null);
  assert.equal(noteMenuAction(undefined), null);
});

test("按更新时间倒序，坏时间排最后", () => {
  const rows = buildRows(
    [
      note({ path: "旧.md", updated: new Date(2025, 0, 2, 9, 0, 0).toISOString() }),
      note({ path: "坏.md", updated: "not a time" }),
      note({ path: "新.md", updated: new Date(2026, 11, 11, 9, 0, 0).toISOString() }),
    ],
    NOW,
  );

  assert.deepEqual(
    rows.map((row) => row.path),
    ["新.md", "旧.md", "坏.md"],
  );
});

test("今年的日期不带年份，往年带", () => {
  assert.equal(formatDay(new Date(2026, 11, 12, 9, 0, 0).toISOString(), NOW), "12.12");
  assert.equal(formatDay(new Date(2025, 2, 5, 9, 0, 0).toISOString(), NOW), "2025.03.05");
  assert.equal(formatDay("0001-01-01T00:00:00Z", NOW), "");
  assert.equal(formatDay("坏时间", NOW), "");
});

test("摘要压成一行，去掉 Markdown 记号，截到 80 字", () => {
  assert.equal(
    excerptOf("# 标题\n\n**今天**去了[河边](https://example.com)，\n\n- 风很大\n- 水很凉"),
    "标题 今天去了河边， 风很大 水很凉",
  );
  assert.equal(excerptOf("```js\nconst a = 1\n```\n正文"), "正文");
  assert.equal(excerptOf("![窗外的树](media/a.webp)正文"), "正文");
  assert.equal(Array.from(excerptOf("字".repeat(120))).length, 80);
});

test("标题为空时给一个替代标题，行不塌", () => {
  const rows = buildRows([note({ path: ".md", title: "" })], NOW);
  assert.equal(rows[0]?.title, "没有标题");
});

test("搜索字段分开保存标题、标签和正文，统一小写", () => {
  const rows = buildRows(
    [note({ path: "初雪.md", title: "初雪", tags: ["日记", "家", "冬天"], body: "窗外落雪 FIRST Snow" })],
    NOW,
  );

  assert.match(rows[0]?.searchTitle ?? "", /初雪/);
  assert.match(rows[0]?.searchTags ?? "", /日记 家 冬天/);
  assert.match(rows[0]?.searchBody ?? "", /窗外落雪 first snow/);
  assert.deepEqual(rows[0]?.tags, ["日记", "家", "冬天"]);
});

test("载入中 → 成功：视图先回骨架再变成 ready，两步都通知订阅者", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note({ path: "一.md" })] }));
  const store = createLibraryStore(cache, () => NOW);
  const seen: string[] = [];
  store.subscribe(() => {
    seen.push(store.get().status);
  });

  assert.equal(store.get().status, "loading");
  await store.load();

  const view = store.get();
  assert.equal(view.status, "ready");
  assert.equal(view.status === "ready" ? view.rows.length : -1, 1);
  assert.deepEqual(seen, ["loading", "ready"]);
});

test("载入失败：视图带后端文案，重试成功后回到 ready", async () => {
  let fail = true;
  const cache = createCache(async () =>
    fail
      ? { ok: false, code: 2003, message: "读不到笔记" }
      : { ok: true, data: [note({ path: "一.md" }), note({ path: "二.md" })] },
  );
  const store = createLibraryStore(cache, () => NOW);

  await store.load();
  assert.deepEqual(store.get(), { status: "failed", message: "读不到笔记" });

  fail = false;
  await store.load();
  const view = store.get();
  assert.equal(view.status, "ready");
  assert.equal(view.status === "ready" ? view.rows.length : -1, 2);
});

test("空库是 ready 加空行，不是失败", async () => {
  const cache = createCache(async () => ({ ok: true, data: [] }));
  const store = createLibraryStore(cache, () => NOW);

  await store.load();

  assert.deepEqual(store.get(), { status: "ready", rows: [] });
});

function pathsOf(store: ReturnType<typeof createLibraryStore>): string[] {
  const view = store.get();
  return view.status === "ready" ? view.rows.map((row) => row.path) : [];
}

test("保存更新的时间变化不自动改目录顺序，refreshOrder 才按最近更新重排", async () => {
  const first = note({
    id: "a",
    path: "a.md",
    updated: new Date(2026, 11, 10, 9, 0, 0).toISOString(),
  });
  const second = note({
    id: "b",
    path: "b.md",
    updated: new Date(2026, 11, 9, 9, 0, 0).toISOString(),
  });
  const cache = createCache(async () => ({ ok: true, data: [first, second] }));
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  cache.replace({ ...second, body: "刚保存", updated: new Date(2026, 11, 12, 9, 0, 0).toISOString() });
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  store.refreshOrder();
  assert.deepEqual(pathsOf(store), ["b.md", "a.md"]);
});

test("新建/复制的新行立即可见并放最前，删除移除，改名保留原位置", async () => {
  const first = note({
    id: "a",
    path: "a.md",
    updated: new Date(2026, 11, 10, 9, 0, 0).toISOString(),
  });
  const second = note({
    id: "b",
    path: "b.md",
    updated: new Date(2026, 11, 9, 9, 0, 0).toISOString(),
  });
  const cache = createCache(async () => ({ ok: true, data: [first, second] }));
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  const copied = note({
    id: "c",
    path: "c.md",
    updated: new Date(2026, 11, 8, 9, 0, 0).toISOString(),
  });
  cache.add(copied);
  assert.deepEqual(pathsOf(store), ["c.md", "a.md", "b.md"]);

  cache.removeById("b");
  assert.deepEqual(pathsOf(store), ["c.md", "a.md"]);

  cache.replace({ ...first, path: "a renamed.md", title: "a renamed" });
  assert.deepEqual(pathsOf(store), ["c.md", "a renamed.md"]);
});

test("refreshOrder 时间相同时保留当前相对顺序", async () => {
  const sameTime = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const first = note({ id: "a", path: "a.md", updated: sameTime });
  const second = note({ id: "b", path: "b.md", updated: sameTime });
  const cache = createCache(async () => ({ ok: true, data: [first, second] }));
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  store.refreshOrder();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);
});
