import assert from "node:assert/strict";
import { test } from "node:test";
import type { Note } from "../shared/types.ts";
import { createCache } from "./cache.ts";
import { createEvents } from "./events.ts";
import type { AppliedChange, EventSource } from "./events.ts";

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function fakeSource(): EventSource & { emit(payload: unknown): void } {
  const listeners = new Set<(payload: unknown) => void>();
  return {
    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(payload) {
      for (const listener of [...listeners]) {
        listener(payload);
      }
    },
  };
}

async function loadedCache(initial: Note[]) {
  const cache = createCache(async () => ({ ok: true, data: initial }));
  await cache.load();
  return cache;
}

test("订阅后端事件：added 放进副本，通知 app，退订后不再收到", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  const off = events.start({
    hasDraft: () => false,
    onApplied: (change) => applied.push(change),
  });

  const added = note({ id: "n2", title: "二", path: "二.md", body: "新篇", mtime: 222 });
  source.emit({ kind: "added", note: added });

  assert.deepEqual(cache.get("二.md"), added);
  assert.deepEqual(applied, [{ kind: "added", note: added }]);

  off();
  source.emit({ kind: "removed", id: "n1", path: "一.md" });
  assert.equal(cache.get("一.md")?.id, "n1");
  assert.equal(applied.length, 1);
});

test("updated 按 id 换副本：路径变了也不留旧副本，并通知 app", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => false, onApplied: (change) => applied.push(change) });

  const renamed = note({ title: "二", path: "二.md", body: "新正文", mtime: 333 });
  source.emit({ kind: "updated", note: renamed });

  assert.equal(cache.get("一.md"), undefined);
  assert.deepEqual(cache.getById("n1"), renamed);
  assert.deepEqual(applied, [{ kind: "updated", note: renamed, draftKept: false }]);
});

test("removed 只在路径与 id 都对得上时删，通知 app", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => false, onApplied: (change) => applied.push(change) });

  source.emit({ kind: "removed", id: "n1", path: "别的.md" });
  assert.equal(cache.get("一.md")?.id, "n1");
  assert.equal(applied.length, 0);

  source.emit({ kind: "removed", id: "n1", path: "一.md" });
  assert.equal(cache.get("一.md"), undefined);
  assert.deepEqual(applied, [{ kind: "removed", id: "n1", path: "一.md" }]);
});

test("有未保存草稿时正文不同的 updated 整条忽略：副本与 mtime 都不动", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => true, onApplied: (change) => applied.push(change) });

  source.emit({ kind: "updated", note: note({ body: "外部新正文", mtime: 999 }) });

  assert.equal(cache.getById("n1")?.body, "旧正文");
  assert.equal(cache.getById("n1")?.mtime, 111);
  assert.equal(applied.length, 0);
});

test("有草稿时外部只改路径/元数据且正文相同：副本更新，草稿保留", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => true, onApplied: (change) => applied.push(change) });

  const renamed = note({ title: "二", path: "二.md", tags: ["新"], mtime: 444 });
  source.emit({ kind: "updated", note: renamed });

  assert.equal(cache.get("一.md"), undefined);
  assert.deepEqual(cache.get("二.md"), renamed);
  assert.deepEqual(applied, [{ kind: "updated", note: renamed, draftKept: true }]);
});

test("有草稿时外部删除忽略：副本与页签数据都留着，草稿不丢", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => true, onApplied: (change) => applied.push(change) });

  source.emit({ kind: "removed", id: "n1", path: "一.md" });

  assert.equal(cache.getById("n1")?.id, "n1");
  assert.equal(applied.length, 0);
});

test("有草稿时同 id 的 added 忽略，不覆盖草稿对应的那篇", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => true, onApplied: (change) => applied.push(change) });

  source.emit({ kind: "added", note: note({ path: "另一篇.md", body: "外部" }) });

  assert.equal(cache.get("另一篇.md"), undefined);
  assert.equal(applied.length, 0);
});

test("形状不对的事件直接忽略，不抛异常、不改副本", async () => {
  const cache = await loadedCache([note()]);
  const source = fakeSource();
  const events = createEvents(cache, source);
  const applied: AppliedChange[] = [];
  events.start({ hasDraft: () => false, onApplied: (change) => applied.push(change) });

  for (const bad of [
    null,
    "x",
    { kind: "unknown" },
    { kind: "updated" },
    { kind: "updated", note: { id: "n1", path: "一.md", body: "x", mtime: 1 } },
    { kind: "added", note: note({ tags: "不是数组" as unknown as string[] }) },
    { kind: "removed", id: "n1" },
    { kind: "removed", path: "一.md" },
  ]) {
    source.emit(bad);
  }

  assert.equal(cache.getById("n1")?.body, "旧正文");
  assert.equal(applied.length, 0);
});
