import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import type { ListData, Note } from "../../shared/types.ts";
import { createLibraryStore } from "./store.ts";
import type { NoteRow } from "./store.ts";

const NOW = new Date(2026, 11, 20, 12, 0, 0);

function note(overrides: Partial<Note> & { path: string }): Note {
  return {
    title: overrides.path.replace(/\.md$/, ""),
    tags: [],
    body: "",
    mtime: 111,
    ...overrides,
  };
}

function cacheOf(notes: Note[]) {
  return createCache(async (): Promise<{ ok: true; data: ListData }> => ({
    ok: true,
    data: { gen: 1, notes },
  }), () => 1);
}

function sampleNotes(): [Note, Note, Note] {
  return [
    note({
      path: "a.md",
      title: "A",
      tags: ["甲"],
      body: "# A 正文 Alpha",
      mtime: new Date(2026, 11, 10, 9, 0, 0).getTime(),
    }),
    note({
      path: "b.md",
      title: "B",
      tags: ["乙"],
      body: "# B 正文 Beta",
      mtime: new Date(2026, 11, 9, 9, 0, 0).getTime(),
    }),
    note({
      path: "c.md",
      title: "C",
      tags: ["丙"],
      body: "# C 正文 Gamma",
      mtime: new Date(2026, 11, 8, 9, 0, 0).getTime(),
    }),
  ];
}

function rowsByPathOf(store: ReturnType<typeof createLibraryStore>): Record<string, NoteRow | undefined> {
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status !== "ready") {
    throw new Error("view not ready");
  }
  return Object.fromEntries(view.rows.map((row) => [row.path, row]));
}

test("只改一篇正文时只换那一行对象，其余行引用不变", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  const before = rowsByPathOf(store);

  const token = cache.setOptimistic("a.md", "Draft A");
  assert.notEqual(token, null);
  const optimistic = rowsByPathOf(store);
  assert.notEqual(optimistic["a.md"], before["a.md"]);
  assert.equal(optimistic["a.md"]?.excerpt, "Draft A");
  assert.equal(optimistic["b.md"], before["b.md"]);
  assert.equal(optimistic["c.md"], before["c.md"]);

  // 标题、标签变化：只换受影响的那一行，其他行继续复用。
  cache.replace({ ...b, title: "B 改名", tags: ["乙", "新"] });
  const renamed = rowsByPathOf(store);
  assert.notEqual(renamed["b.md"], optimistic["b.md"]);
  assert.equal(renamed["b.md"]?.title, "B 改名");
  assert.equal(renamed["a.md"], optimistic["a.md"]);
  assert.equal(renamed["c.md"], optimistic["c.md"]);
});

test("撤乐观正文后显示内容不变：不通知订阅者，行对象继续复用", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const token = cache.setOptimistic("a.md", "Draft A");
  assert.equal(notified, 1);

  // 保存成功：确认副本的正文与乐观显示一致，只有修改时间推进。
  cache.replace({ ...a, body: "Draft A", mtime: new Date(2026, 11, 11, 9, 0, 0).getTime() });
  assert.equal(notified, 2);
  const replacedView = store.get();
  assert.equal(replacedView.status, "ready");
  if (replacedView.status !== "ready") {
    throw new Error("view not ready");
  }

  // 再撤乐观正文：显示内容与上一版逐行相同，不再通知，视图与行数组都保持同一引用。
  cache.clearOptimistic(token!);
  assert.equal(notified, 2);
  const settledView = store.get();
  assert.equal(settledView, replacedView);
  assert.equal(rowsByPathOf(store)["a.md"]?.excerpt, "Draft A");
  assert.equal(rowsByPathOf(store)["b.md"]?.excerpt, "B 正文 Beta");
});

test("刷新排序只改行顺序，行对象本身继续复用", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  const before = rowsByPathOf(store);

  // B 被改到最新：不自动重排，只有这一行换新。
  cache.replace({ ...b, mtime: new Date(2026, 11, 12, 9, 0, 0).getTime() });
  const edited = rowsByPathOf(store);
  assert.equal(edited["a.md"], before["a.md"]);
  assert.equal(edited["c.md"], before["c.md"]);
  assert.notEqual(edited["b.md"], before["b.md"]);

  store.refreshOrder();
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status !== "ready") {
    throw new Error("view not ready");
  }
  assert.deepEqual(view.rows.map((row) => row.path), ["b.md", "a.md", "c.md"]);
  assert.equal(view.rows[0], edited["b.md"]);
  assert.equal(view.rows[1], edited["a.md"]);
  assert.equal(view.rows[2], edited["c.md"]);
});
