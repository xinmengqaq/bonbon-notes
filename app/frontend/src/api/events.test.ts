import assert from "node:assert/strict";
import { test } from "node:test";
import type { MediaEvent, Note, NoteRef } from "../shared/types.ts";
import { createCache } from "./cache.ts";
import { createEvents, createMediaEvents } from "./events.ts";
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

function genHolder(initial = 1) {
  let gen = initial;
  return {
    get: () => gen,
    set: (next: number) => {
      gen = next;
    },
  };
}

async function loadedCache(initial: Note[], gen = 1) {
  const cache = createCache(async () => ({ ok: true, data: { gen, notes: initial } }), () => gen);
  await cache.load();
  return cache;
}

function setup(
  initial: Note[],
  options: {
    hasDraft?: (ref: NoteRef) => boolean;
    onDraftConflict?: (ref: NoteRef, disk: Note | null) => void;
  } = {},
) {
  const gen = genHolder();
  const source = fakeSource();
  const applied: AppliedChange[] = [];
  const state = { hasDraft: options.hasDraft ?? (() => false) };
  let events: ReturnType<typeof createEvents>;
  const ready = loadedCache(initial).then((cache) => {
    events = createEvents(cache, source, gen.get);
    const off = events.start({
      hasDraft: (ref) => state.hasDraft(ref),
      onApplied: (change) => applied.push(change),
      ...(options.onDraftConflict === undefined
        ? {}
        : { onDraftConflict: options.onDraftConflict }),
    });
    return { cache, events, off, applied, gen, source, state };
  });
  return ready;
}

test("订阅后端事件：added 放进副本，通知 app，退订后不再收到", async () => {
  const h = await setup([note()]);

  const added = note({ id: "n2", title: "二", path: "二.md", body: "新篇", mtime: 222 });
  h.source.emit({ kind: "added", gen: 1, path: "二.md", note: added });

  assert.deepEqual(h.cache.get("二.md"), added);
  assert.deepEqual(h.applied, [{ kind: "added", note: added }]);

  h.off();
  h.source.emit({ kind: "removed", gen: 1, id: "n1", path: "一.md" });
  assert.equal(h.cache.get("一.md")?.id, "n1");
  assert.equal(h.applied.length, 1);
});

test("旧代际事件（added/updated/removed）一律忽略；新代际第一条真实事件正常应用", async () => {
  const h = await setup([note()]);
  h.gen.set(2);

  for (const payload of [
    { kind: "added", gen: 1, path: "新.md", note: note({ id: "n9", path: "新.md", body: "旧库" }) },
    { kind: "updated", gen: 1, path: "一.md", note: note({ body: "旧库改名" }) },
    { kind: "removed", gen: 1, id: "n1", path: "一.md" },
  ]) {
    h.source.emit(payload);
  }
  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("新.md"), undefined);
  assert.equal(h.applied.length, 0);

  const fresh = note({ body: "新库", mtime: 222 });
  h.source.emit({ kind: "updated", gen: 2, path: "一.md", note: fresh });
  assert.equal(h.cache.get("一.md")?.body, "新库");
  assert.deepEqual(h.applied, [{ kind: "updated", note: fresh, draftKept: false }]);
});

test("A→B→A 同路径同 id 不同正文：gen=1 的事件在 gen=3 中仍无效", async () => {
  const h = await setup([note({ body: "第一次A" })], { hasDraft: () => false });
  h.gen.set(2);
  h.cache.add(note({ body: "B" }));
  h.gen.set(3);
  h.cache.add(note({ body: "第二次A" }));
  const before = h.applied.length;

  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: note({ body: "旧A" }) });
  h.source.emit({ kind: "updated", gen: 2, path: "一.md", note: note({ body: "旧B" }) });
  h.source.emit({ kind: "removed", gen: 1, id: "n1", path: "一.md" });

  assert.equal(h.cache.get("一.md")?.body, "第二次A");
  assert.equal(h.applied.length, before);

  h.source.emit({ kind: "updated", gen: 3, path: "一.md", note: note({ body: "第二次A改" }) });
  assert.equal(h.cache.get("一.md")?.body, "第二次A改");
  assert.equal(h.applied.length, before + 1);
});

test("updated 带 previousPath 时按旧路径显式改名，同 id 另一份路径不受影响", async () => {
  const first = note({ path: "a.md", body: "甲" });
  const second = note({ path: "b.md", body: "乙" });
  const h = await setup([first, second]);

  const renamed = note({ path: "c.md", title: "改名", body: "甲", mtime: 222 });
  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "c.md",
    previousPath: "a.md",
    note: renamed,
  });

  assert.equal(h.cache.get("a.md"), undefined);
  assert.equal(h.cache.get("c.md"), renamed);
  assert.equal(h.cache.get("b.md")?.body, "乙");
  assert.deepEqual(h.applied, [
    { kind: "updated", note: renamed, draftKept: false, previousPath: "a.md" },
  ]);
});

test("有草稿时外部只改名/改元数据且正文相同：副本更新路径，草稿保留", async () => {
  const h = await setup([note()], {
    hasDraft: (ref) => ref.id === "n1" && ref.path === "一.md",
  });

  const renamed = note({ title: "二", path: "二.md", tags: ["新"], mtime: 444 });
  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "二.md",
    previousPath: "一.md",
    note: renamed,
  });

  assert.equal(h.cache.get("一.md"), undefined);
  assert.deepEqual(h.cache.get("二.md"), renamed);
  assert.deepEqual(h.applied, [
    { kind: "updated", note: renamed, draftKept: true, previousPath: "一.md" },
  ]);
});

test("有草稿时正文不同的 updated 整条忽略：副本与 mtime 都不动", async () => {
  const h = await setup([note()], {
    hasDraft: (ref) => ref.id === "n1" && ref.path === "一.md",
  });

  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: note({ body: "外部新正文", mtime: 999 }) });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("一.md")?.mtime, 111);
  assert.equal(h.applied.length, 0);
});

test("removed 只在指定路径移除；同 id 另一份仍存在时保留，草稿属于另一路径不阻塞删除", async () => {
  const first = note({ path: "a.md", id: "same" });
  const second = note({ path: "b.md", id: "same" });
  const h = await setup([first, second], {
    hasDraft: (ref) => ref.path === "b.md",
  });

  h.source.emit({ kind: "removed", gen: 1, id: "same", path: "别的.md" });
  assert.equal(h.cache.all().length, 2);
  assert.equal(h.applied.length, 0);

  h.source.emit({ kind: "removed", gen: 1, id: "same", path: "a.md" });
  assert.equal(h.cache.get("a.md"), undefined);
  assert.equal(h.cache.get("b.md")?.id, "same");
  assert.deepEqual(h.applied, [{ kind: "removed", id: "same", path: "a.md" }]);
});

test("有草稿的路径被外部删除：该路径副本、草稿都保住，同 id 幸存副本不受影响", async () => {
  const first = note({ path: "a.md", id: "same" });
  const second = note({ path: "b.md", id: "same" });
  const h = await setup([first, second], {
    hasDraft: (ref) => ref.id === "same" && ref.path === "a.md",
  });

  h.source.emit({ kind: "removed", gen: 1, id: "same", path: "a.md" });

  assert.equal(h.cache.get("a.md")?.id, "same");
  assert.equal(h.cache.get("b.md")?.id, "same");
  assert.equal(h.applied.length, 0);
});

test("同 id 的 added 到另一路径：不因旧路径有草稿而忽略，也不覆盖草稿对应的那篇", async () => {
  const h = await setup([note()], {
    hasDraft: (ref) => ref.id === "n1" && ref.path === "一.md",
  });

  const copy = note({ path: "副本.md", body: "外部副本" });
  h.source.emit({ kind: "added", gen: 1, path: "副本.md", note: copy });

  assert.equal(h.cache.get("副本.md"), copy);
  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.deepEqual(h.applied, [{ kind: "added", note: copy }]);
});

test("先 removed 有草稿的 a 被忽略，再 added 同 id 的 d 仍按新路径加入，草稿留在 a", async () => {
  const a = note({ id: "same", path: "a.md", body: "a旧" });
  const d = note({ id: "same", path: "d.md", body: "d新", mtime: 333 });
  const h = await setup([a], {
    hasDraft: (ref) => ref.id === "same" && ref.path === "a.md",
  });

  h.source.emit({ kind: "removed", gen: 1, id: "same", path: "a.md" });
  h.source.emit({ kind: "added", gen: 1, path: "d.md", note: d });

  assert.equal(h.cache.get("a.md")?.body, "a旧");
  assert.deepEqual(h.cache.get("d.md"), d);
  assert.deepEqual(h.applied, [{ kind: "added", note: d }]);
});

test("同路径换了 id：视为旧身份失效，返回 previousId 且不猜测配对", async () => {
  const h = await setup([note({ id: "old", path: "一.md" })], {
    hasDraft: (ref) => ref.id === "old" && ref.path === "一.md",
  });

  const replaced = note({ id: "new", path: "一.md", body: "新身份" });
  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: replaced });

  assert.equal(h.cache.get("一.md")?.id, "new");
  assert.deepEqual(h.applied, [
    { kind: "updated", note: replaced, draftKept: false, previousId: "old" },
  ]);
});

test("有草稿时正文不同或文件消失只回调冲突线索，不改副本、不动草稿", async () => {
  const clues: { ref: NoteRef; disk: Note | null }[] = [];
  const h = await setup([note()], {
    hasDraft: () => true,
    onDraftConflict: (ref, disk) => clues.push({ ref, disk }),
  });

  const external = note({ body: "外部 V2", mtime: 222 });
  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: external });
  h.source.emit({ kind: "removed", gen: 1, id: "n1", path: "一.md" });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("一.md")?.mtime, 111);
  assert.deepEqual(h.applied, []);
  assert.deepEqual(clues, [
    { ref: { id: "n1", path: "一.md" }, disk: external },
    { ref: { id: "n1", path: "一.md" }, disk: null },
  ]);
});

test("有草稿时外部改名但正文不同：迁走前只回调旧路径与磁盘侧笔记，不改副本", async () => {
  const clues: { ref: NoteRef; disk: Note | null }[] = [];
  const h = await setup([note()], {
    hasDraft: () => true,
    onDraftConflict: (ref, disk) => clues.push({ ref, disk }),
  });
  const renamed = note({ path: "二.md", title: "二", body: "外部新正文", mtime: 222 });

  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "二.md",
    previousPath: "一.md",
    note: renamed,
  });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("二.md"), undefined);
  assert.deepEqual(h.applied, []);
  assert.deepEqual(clues, [{ ref: { id: "n1", path: "一.md" }, disk: renamed }]);
});

test("无活动库（代际 0）时忽略旧事件；重新启用新代际后第一条事件正常应用", async () => {
  const h = await setup([note()]);
  h.gen.set(0);

  for (const payload of [
    { kind: "updated", gen: 1, path: "一.md", note: note({ body: "旧库" }) },
    { kind: "removed", gen: 1, id: "n1", path: "一.md" },
  ]) {
    h.source.emit(payload);
  }
  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.applied.length, 0);

  h.gen.set(4);
  const fresh = note({ body: "重新启用" });
  h.source.emit({ kind: "updated", gen: 4, path: "一.md", note: fresh });
  assert.equal(h.cache.get("一.md")?.body, "重新启用");
  assert.equal(h.applied.length, 1);
});

test("形状不对或代际不合法的事件直接忽略，不抛异常、不改副本", async () => {
  const h = await setup([note()]);

  for (const bad of [
    null,
    "x",
    { kind: "unknown", gen: 1 },
    { kind: "updated", gen: 1 },
    { kind: "updated", gen: 1, note: note() },
    { kind: "updated", gen: 1, path: "别的.md", note: note() },
    { kind: "updated", gen: 0, path: "一.md", note: note({ body: "x" }) },
    { kind: "updated", gen: 1.5, path: "一.md", note: note({ body: "x" }) },
    { kind: "updated", gen: "1", path: "一.md", note: note({ body: "x" }) },
    { kind: "updated", gen: 1, path: "一.md", previousPath: 1, note: note({ body: "x" }) },
    {
      kind: "updated",
      gen: 1,
      path: "一.md",
      note: { id: "n1", path: "一.md", body: "x", mtime: 1 },
    },
    {
      kind: "added",
      gen: 1,
      path: "二.md",
      note: note({ path: "二.md", tags: "不是数组" as unknown as string[] }),
    },
    { kind: "removed", gen: 1, id: "n1" },
    { kind: "removed", gen: 1, path: "一.md" },
    { kind: "removed", gen: 1, id: "", path: "一.md" },
  ]) {
    h.source.emit(bad);
  }

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("二.md"), undefined);
  assert.equal(h.applied.length, 0);
});

test("媒体失效事件只接受当前库代际和合法库内相对路径", () => {
  const source = fakeSource();
  const gen = genHolder();
  const events = createMediaEvents(source, gen.get);
  const got: MediaEvent[] = [];
  const off = events.start((event) => got.push(event));

  source.emit({ path: "笔记/assets/图.png", gen: 1 });
  for (const payload of [
    { path: "笔记/assets/图.png", gen: 2 },
    { path: "/abs.png", gen: 1 },
    { path: "../a.png", gen: 1 },
    { path: "a//b.png", gen: 1 },
    { path: "a\b.png", gen: 1 },
    { path: "https://example.com/a.png", gen: 1 },
    { path: "", gen: 1 },
    { path: "a.png", gen: 0 },
    { path: "a.png", gen: "1" },
    { path: "media/2026/a.png", gen: 1 },
    { path: "covers/a.png", gen: 1 },
    { path: ".bonbon-notes/media/2026/a.png", gen: 1 },
    { path: ".bonbon-notes/covers/a.png", gen: 1 },
    { path: "Media/2026/a.png", gen: 1 },
    null,
  ]) {
    source.emit(payload);
  }
  assert.deepEqual(got, [{ path: "笔记/assets/图.png", gen: 1 }]);
  source.emit({ path: ".bonbon-notes/other/a.png", gen: 1 });
  assert.deepEqual(got, [
    { path: "笔记/assets/图.png", gen: 1 },
    { path: ".bonbon-notes/other/a.png", gen: 1 },
  ]);

  gen.set(2);
  source.emit({ path: "b.png", gen: 2 });
  assert.deepEqual(got, [
    { path: "笔记/assets/图.png", gen: 1 },
    { path: ".bonbon-notes/other/a.png", gen: 1 },
    { path: "b.png", gen: 2 },
  ]);
  off();
  source.emit({ path: "c.png", gen: 2 });
  assert.equal(got.length, 3);
});

test("onEvent 在每条当前代际 watch 事件到达后触发（含草稿冲突不改副本）；旧代际与畸形载荷不触发", async () => {
  const cache = await loadedCache([note()], 2);
  const gen = genHolder(2);
  const source = fakeSource();
  const events = createEvents(cache, source, gen.get);
  let count = 0;
  const applied: AppliedChange[] = [];
  events.start({
    hasDraft: () => true,
    onApplied: (change) => applied.push(change),
    onEvent: () => {
      count += 1;
    },
  });

  source.emit({ kind: "updated", gen: 1, path: "一.md", note: note({ body: "旧库" }) });
  source.emit(null);
  source.emit({ kind: "updated", gen: 2, path: "一.md", note: note({ body: "外部不同" }) });
  assert.equal(count, 1);
  assert.deepEqual(applied, []);

  source.emit({
    kind: "added",
    gen: 2,
    path: "二.md",
    note: note({ id: "n2", title: "二", path: "二.md", body: "", mtime: 222 }),
  });
  assert.equal(count, 2);
  assert.equal(applied.length, 1);
});
