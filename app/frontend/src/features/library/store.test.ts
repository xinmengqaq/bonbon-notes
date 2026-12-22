import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import type { Outcome } from "../../shared/call.ts";
import type { ListData, ListFoldersData, Note } from "../../shared/types.ts";
import { buildRows, createLibraryStore, excerptOf, formatDay } from "./store.ts";
import { buildTree } from "./tree.ts";

const NOW = new Date(2026, 11, 20, 12, 0, 0);

function note(overrides: Partial<Note> & { path: string }): Note {
  return {
    id: `id-${overrides.path}`,
    title: overrides.path.replace(/\.md$/, ""),
    tags: [],
    body: "",
    created: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
    updated: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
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

/** 记录每次正文派生实际处理的路径；默认派生结果仍由 excerptOf + toLowerCase 得出。 */
function countingDeriver() {
  const calls: string[] = [];
  const deriveBody = (path: string, body: string) => {
    calls.push(path);
    return { excerpt: excerptOf(body), searchBody: body.toLowerCase() };
  };
  const take = () => {
    const paths = [...calls].sort();
    calls.length = 0;
    return paths;
  };
  return { deriveBody, take };
}

function rowAt(store: ReturnType<typeof createLibraryStore>, path: string) {
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status !== "ready") {
    throw new Error("view not ready");
  }
  return view.rows.find((row) => row.path === path);
}

function sampleNotes(): [Note, Note, Note] {
  return [
    note({
      id: "a",
      path: "a.md",
      title: "A",
      tags: ["甲"],
      body: "# A 正文 Alpha",
      updated: new Date(2026, 11, 10, 9, 0, 0).toISOString(),
    }),
    note({
      id: "b",
      path: "b.md",
      title: "B",
      tags: ["乙"],
      body: "# B 正文 Beta",
      updated: new Date(2026, 11, 9, 9, 0, 0).toISOString(),
    }),
    note({
      id: "c",
      path: "c.md",
      title: "C",
      tags: ["丙"],
      body: "# C 正文 Gamma",
      updated: new Date(2026, 11, 8, 9, 0, 0).toISOString(),
    }),
  ];
}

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
  assert.equal(rows[0]?.mtime, 111);
});

test("载入中 → 成功：视图先回骨架再变成 ready，两步都通知订阅者", async () => {
  const store = createLibraryStore(cacheOf([note({ path: "一.md" })]), () => NOW);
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
  const cache = createCache(
    async () =>
      fail
        ? { ok: false, code: 2003, message: "读不到笔记" }
        : { ok: true, data: { gen: 1, notes: [note({ path: "一.md" }), note({ path: "二.md" })] } },
    () => 1,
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
  const store = createLibraryStore(cacheOf([]), () => NOW);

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
  const cache = cacheOf([first, second]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  cache.replace({ ...second, body: "刚保存", updated: new Date(2026, 11, 12, 9, 0, 0).toISOString() });
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  store.refreshOrder();
  assert.deepEqual(pathsOf(store), ["b.md", "a.md"]);
});

test("新建/复制的新行立即可见并放最前，删除只移除对应路径，显式改名保留原位置", async () => {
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
  const cache = cacheOf([first, second]);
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

  cache.remove("b.md", "b");
  assert.deepEqual(pathsOf(store), ["c.md", "a.md"]);

  cache.rename("a.md", { ...first, path: "a renamed.md", title: "a renamed" });
  assert.deepEqual(pathsOf(store), ["c.md", "a renamed.md"]);
});

test("同 id 多份文件都保留为独立行；删一份只移除那一行，改名不误配另一行", async () => {
  const first = note({ id: "same", path: "a.md", title: "A" });
  const second = note({ id: "same", path: "b.md", title: "B" });
  const third = note({ id: "other", path: "c.md", title: "C" });
  const cache = cacheOf([first, second, third]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  const initial = pathsOf(store);
  assert.equal(initial.length, 3);
  assert.deepEqual([...initial].sort(), ["a.md", "b.md", "c.md"]);

  // 改名 b.md → renamed.md：只应保留 b.md 原来的位置，不能按 id 误配。
  const bIndex = initial.indexOf("b.md");
  cache.rename("b.md", { ...second, path: "renamed.md", title: "B2" });
  const afterRename = pathsOf(store);
  assert.equal(afterRename[bIndex], "renamed.md");
  assert.equal(afterRename.includes("b.md"), false);
  assert.equal(afterRename.includes("a.md"), true);
  assert.equal(afterRename.length, 3);

  // 删 a.md 只移除它，同 id 的 renamed.md 与其它行保留。
  cache.remove("a.md", "same");
  assert.deepEqual(
    pathsOf(store).sort(),
    ["c.md", "renamed.md"],
  );
  const rows = store.get();
  assert.equal(rows.status, "ready");
  if (rows.status === "ready") {
    assert.equal(rows.rows.some((row) => row.path === "a.md"), false);
  }
});

test("同 id 另一路径新建/复制时按路径插入，不吞掉现有行，旧标签不残留", async () => {
  const first = note({ id: "same", path: "a.md", title: "A", tags: ["旧标签"] });
  const cache = cacheOf([first]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();

  const copy = note({
    id: "same",
    path: "a (2).md",
    title: "A (2)",
    tags: ["新标签"],
  });
  cache.add(copy);
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    assert.deepEqual(
      view.rows.map((row) => row.path).sort(),
      ["a (2).md", "a.md"],
    );
    assert.deepEqual(
      view.rows.map((row) => row.tags[0]).sort(),
      ["新标签", "旧标签"],
    );
  }
  assert.deepEqual(cache.tagCandidates().map((c) => c.tag).sort(), ["新标签", "旧标签"]);

  cache.remove("a.md", "same");
  const remaining = store.get();
  assert.equal(remaining.status, "ready");
  if (remaining.status === "ready") {
    assert.deepEqual(remaining.rows.map((row) => row.path), ["a (2).md"]);
    assert.deepEqual(remaining.rows[0]?.tags, ["新标签"]);
  }
});

test("同名路径换身份时替换该行，不残留旧身份草稿配对到目录", async () => {
  const oldNote = note({ id: "old", path: "a.md", title: "旧", tags: ["旧"] });
  const cache = cacheOf([oldNote]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();

  cache.add(note({ id: "new", path: "a.md", title: "新", tags: ["新"] }));
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0]?.id, "new");
    assert.equal(view.rows[0]?.title, "新");
    assert.deepEqual(view.rows[0]?.tags, ["新"]);
  }
});

test("refreshOrder 时间相同时保留当前相对顺序", async () => {
  const sameTime = new Date(2026, 11, 10, 9, 0, 0).toISOString();
  const first = note({ id: "a", path: "a.md", updated: sameTime });
  const second = note({ id: "b", path: "b.md", updated: sameTime });
  const cache = cacheOf([first, second]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);

  store.refreshOrder();
  assert.deepEqual(pathsOf(store), ["a.md", "b.md"]);
});

test("正文派生缓存：首次全算，只改 A 时 B/C 不重算；标题标签变化复用正文", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);

  await store.load();
  assert.deepEqual(take(), ["a.md", "b.md", "c.md"]);

  const token = cache.setOptimistic("a.md", "a", "Draft A");
  assert.notEqual(token, null);
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.searchBody, "draft a");
  assert.equal(rowAt(store, "b.md")?.searchBody, "# b 正文 beta");
  assert.equal(rowAt(store, "c.md")?.excerpt, "C 正文 Gamma");

  // 标题和标签变化不碰正文缓存，但行上的标题、标签、搜索标签按当前值更新。
  cache.replace({ ...a, title: "A 改名", tags: ["甲", "新"] });
  assert.deepEqual(take(), []);
  assert.equal(rowAt(store, "a.md")?.title, "A 改名");
  assert.match(rowAt(store, "a.md")?.searchTags ?? "", /新/);
  assert.equal(rowAt(store, "a.md")?.searchBody, "draft a");

  // 保存成功：响应先落到确认副本，再撤乐观正文；正文与乐观显示一致，不需要重算。
  cache.replace({
    ...a,
    title: "A 改名",
    tags: ["甲", "新"],
    body: "Draft A",
    updated: new Date(2026, 11, 11, 9, 0, 0).toISOString(),
  });
  cache.clearOptimistic(token!);
  assert.deepEqual(take(), []);
  assert.equal(rowAt(store, "a.md")?.excerpt, "Draft A");
  assert.equal(rowAt(store, "a.md")?.searchBody, "draft a");
});

test("保存失败回滚只重算 A，搜索字段恢复旧正文", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);
  await store.load();
  take();

  const token = cache.setOptimistic("a.md", "a", "Draft B");
  assert.notEqual(token, null);
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.searchBody, "draft b");
  assert.equal(rowAt(store, "a.md")?.excerpt, "Draft B");

  cache.clearOptimistic(token!);
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.searchBody, "# a 正文 alpha");
  assert.equal(rowAt(store, "a.md")?.excerpt, "A 正文 Alpha");
  assert.equal(rowAt(store, "b.md")?.searchBody, "# b 正文 beta");
});

test("改名移除旧路径键并可迁移同正文结果；同 ID 不同路径正文缓存互不覆盖", async () => {
  const first = note({
    id: "same",
    path: "a.md",
    title: "A",
    tags: ["甲"],
    body: "甲正文",
    updated: new Date(2026, 11, 10, 9, 0, 0).toISOString(),
  });
  const second = note({
    id: "same",
    path: "b.md",
    title: "B",
    tags: ["乙"],
    body: "乙正文",
    updated: new Date(2026, 11, 9, 9, 0, 0).toISOString(),
  });
  const cache = cacheOf([first, second]);
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);
  await store.load();
  assert.deepEqual(take(), ["a.md", "b.md"]);

  // 同 id 多路径各按自己的正文缓存。
  cache.setOptimistic("a.md", "same", "甲改");
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.excerpt, "甲改");
  assert.equal(rowAt(store, "b.md")?.excerpt, "乙正文");

  // 改名同正文迁移缓存，旧路径键移除。
  cache.rename("b.md", { ...second, path: "b2.md", title: "B2" });
  assert.deepEqual(take(), []);
  assert.equal(rowAt(store, "b.md"), undefined);
  assert.equal(rowAt(store, "b2.md")?.excerpt, "乙正文");

  // 旧路径重新出现不能复用改名前的缓存。
  cache.add(
    note({
      id: "fresh-b",
      path: "b.md",
      title: "B新",
      body: "丙正文",
      tags: [],
      updated: new Date(2026, 11, 8, 9, 0, 0).toISOString(),
    }),
  );
  assert.deepEqual(take(), ["b.md"]);
  assert.equal(rowAt(store, "b.md")?.excerpt, "丙正文");

  // 改名同时改正文只重算新路径，旧路径键不残留。
  cache.rename("b2.md", { ...second, path: "b3.md", body: "乙新", title: "B3" });
  assert.deepEqual(take(), ["b3.md"]);
  assert.equal(rowAt(store, "b2.md"), undefined);
  assert.equal(rowAt(store, "b3.md")?.excerpt, "乙新");
});

test("外部或本地删除清除该路径正文缓存，重新出现重新计算", async () => {
  const [a, b] = sampleNotes();
  const cache = cacheOf([a, b]);
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);
  await store.load();
  take();

  assert.equal(cache.remove("a.md", "a"), true);
  assert.deepEqual(take(), []);
  assert.equal(rowAt(store, "a.md"), undefined);

  cache.add(a);
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.excerpt, "A 正文 Alpha");

  assert.equal(cache.remove("a.md", "a"), true);
  take();
  cache.add({ ...a, body: "A 重生" });
  assert.deepEqual(take(), ["a.md"]);
  assert.equal(rowAt(store, "a.md")?.excerpt, "A 重生");
});

test("跨日后日期按当前时间重算，正文缓存不失效", async () => {
  const [a, b] = sampleNotes();
  let current = NOW;
  const cache = cacheOf([a, b]);
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => current, deriveBody);
  await store.load();
  assert.equal(rowAt(store, "a.md")?.day, "12.10");
  take();

  current = new Date(2027, 11, 20, 12, 0, 0);
  store.refreshOrder();
  assert.equal(rowAt(store, "a.md")?.day, "2026.12.10");
  assert.deepEqual(take(), []);
});

test("整库 load 清空正文缓存；换库后只算新库笔记", async () => {
  let currentNotes: Note[] = sampleNotes();
  const cache = createCache(
    async (): Promise<{ ok: true; data: ListData }> => ({
      ok: true,
      data: { gen: 1, notes: currentNotes },
    }),
    () => 1,
  );
  const { deriveBody, take } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);

  await store.load();
  assert.deepEqual(take(), ["a.md", "b.md", "c.md"]);

  // 重新载入同一库也清空全部正文缓存并重算。
  await store.load();
  assert.deepEqual(take(), ["a.md", "b.md", "c.md"]);

  const d = note({
    id: "d",
    path: "d.md",
    title: "D",
    tags: ["丁"],
    body: "丁正文",
    updated: new Date(2026, 11, 7, 9, 0, 0).toISOString(),
  });
  currentNotes = [d];
  await store.load();
  assert.deepEqual(take(), ["d.md"]);
  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    assert.deepEqual(view.rows.map((row) => row.path), ["d.md"]);
    assert.deepEqual(view.rows[0]?.tags, ["丁"]);
  }
});

test("多次目录变化后与新建 store 重新加载同一库的结果一致，无旧行旧标签", async () => {
  const [a, b, c] = sampleNotes();
  const cache = cacheOf([a, b, c]);
  const { deriveBody } = countingDeriver();
  const store = createLibraryStore(cache, () => NOW, deriveBody);
  await store.load();

  cache.replace({
    ...b,
    body: "B 新正文",
    tags: ["新标签"],
    title: "B 改",
    updated: new Date(2026, 11, 11, 9, 0, 0).toISOString(),
  });
  cache.rename("c.md", { ...c, path: "c-改名.md", title: "C2", tags: ["改名标签"], body: "C2 正文" });
  cache.remove("a.md", "a");
  store.refreshOrder();

  const finalNotes = cache.all();
  const freshCache = cacheOf(finalNotes);
  const fresh = createLibraryStore(freshCache, () => NOW);
  await fresh.load();

  assert.deepEqual(store.get(), fresh.get());
  assert.deepEqual(cache.tagCandidates(), freshCache.tagCandidates());
  assert.deepEqual(cache.tagCandidates().map((candidate) => candidate.tag).sort(), ["改名标签", "新标签"]);
});

test("新路径在所在目录置顶，同目录改名不挪位", async () => {
  const old = note({
    id: "old",
    path: "工作/旧.md",
    updated: new Date(2026, 11, 10, 9, 0, 0).toISOString(),
  });
  const tail = note({
    id: "tail",
    path: "工作/后.md",
    updated: new Date(2026, 11, 9, 9, 0, 0).toISOString(),
  });
  const root = note({
    id: "root",
    path: "根.md",
    updated: new Date(2026, 11, 11, 9, 0, 0).toISOString(),
  });
  const cache = cacheOf([old, tail, root]);
  const store = createLibraryStore(cache, () => NOW);
  await store.load();

  function notesInFolder(folder: string): string[] {
    const view = store.get();
    if (view.status !== "ready") {
      throw new Error("view not ready");
    }
    return buildTree(view.rows, new Set())
      .flatMap((row) => (row.kind === "note" ? [row.row.path] : []))
      .filter((path) =>
        folder === "" ? !path.includes("/") : path.startsWith(`${folder}/`),
      );
  }

  assert.deepEqual(notesInFolder("工作"), ["工作/旧.md", "工作/后.md"]);

  // 新笔记即使更新时间更早，也放在整库平铺顺序最前，即所在目录的笔记区最前。
  cache.add(
    note({
      id: "fresh",
      path: "工作/新.md",
      updated: new Date(2026, 11, 1, 9, 0, 0).toISOString(),
    }),
  );
  assert.equal(pathsOf(store)[0], "工作/新.md");
  assert.deepEqual(notesInFolder("工作"), ["工作/新.md", "工作/旧.md", "工作/后.md"]);
  assert.equal(notesInFolder("").includes("根.md"), true);

  // 同目录显式改名只换路径，不改变它在目录笔记区里的相对位置。
  cache.rename("工作/旧.md", {
    ...old,
    path: "工作/改名.md",
    title: "改名",
    updated: new Date(2026, 11, 15, 9, 0, 0).toISOString(),
  });
  assert.deepEqual(notesInFolder("工作"), ["工作/新.md", "工作/改名.md", "工作/后.md"]);
  assert.equal(notesInFolder("工作").includes("工作/旧.md"), false);

  // 跨目录移动按新路径放到目标目录笔记区最前（即使更新时间比目标目录已有笔记早）。
  cache.rename("工作/改名.md", {
    ...old,
    path: "学习/改名.md",
    title: "改名",
    updated: new Date(2026, 10, 1, 9, 0, 0).toISOString(),
  });
  assert.equal(notesInFolder("工作").includes("工作/改名.md"), false);
  assert.equal(notesInFolder("学习")[0], "学习/改名.md");
});

test("load 并入可信目录枚举：空文件夹进树、没有数量，全部折叠包含空文件夹", async () => {
  const cache = cacheOf([note({ id: "a", path: "work/一.md" })]);
  const store = createLibraryStore(cache, () => NOW, undefined, async () => ({
    ok: true,
    data: { dirs: ["work", "work/empty", "archive"] },
  }));
  await store.load();

  const view = store.get();
  assert.equal(view.status, "ready");
  assert.deepEqual([...store.treeState().folders].sort(), ["archive", "work", "work/empty"]);
  if (view.status !== "ready") {
    throw new Error("view not ready");
  }
  const rows = buildTree(view.rows, new Set(), store.treeState().folders);
  assert.equal(
    rows.some((row) => row.kind === "folder" && row.path === "work/empty"),
    true,
  );
  // 笔记的平铺顺序与排序规则不受文件夹列表影响。
  assert.deepEqual(
    view.rows.map((row) => row.path),
    ["work/一.md"],
  );

  store.collapseAll();
  assert.deepEqual([...store.treeState().collapsed].sort(), ["archive", "work", "work/empty"]);
});

test("refreshFolders 成功更新文件夹并通知；列表未变不通知；失败按目录加载失败展示", async () => {
  let dirs = ["work"];
  let outcome: Outcome<ListFoldersData> = { ok: true, data: { dirs } };
  let calls = 0;
  const cache = cacheOf([note({ id: "a", path: "work/一.md" })]);
  const store = createLibraryStore(cache, () => NOW, undefined, async () => {
    calls += 1;
    return outcome;
  });
  await store.load();
  assert.equal(calls, 1);

  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  assert.deepEqual(await store.refreshFolders(), { ok: true, data: undefined });
  assert.equal(calls, 2);
  assert.equal(notified, 0);

  dirs = ["work", "新文件夹"];
  outcome = { ok: true, data: { dirs } };
  assert.deepEqual(await store.refreshFolders(), { ok: true, data: undefined });
  assert.equal(calls, 3);
  assert.equal(notified, 1);
  assert.deepEqual([...store.treeState().folders], ["work", "新文件夹"]);

  outcome = { ok: false, code: 2003, message: "读不到笔记文件夹，看看它还在不在原处" };
  assert.deepEqual(await store.refreshFolders(), {
    ok: false,
    code: 2003,
    message: "读不到笔记文件夹，看看它还在不在原处",
  });
  assert.deepEqual(store.get(), {
    status: "failed",
    message: "读不到笔记文件夹，看看它还在不在原处",
  });

  dirs = ["work", "新文件夹", "重试后有"];
  outcome = { ok: true, data: { dirs } };
  await store.load();
  assert.equal(store.get().status, "ready");
  assert.deepEqual([...store.treeState().folders], ["work", "新文件夹", "重试后有"]);
});

test("进库时文件夹枚举失败按目录加载失败展示，不伪造空树；重试成功后恢复", async () => {
  let fail = true;
  const cache = cacheOf([note({ id: "a", path: "work/一.md" })]);
  const store = createLibraryStore(cache, () => NOW, undefined, async () =>
    fail
      ? { ok: false, code: 2003, message: "读不到笔记文件夹" }
      : { ok: true, data: { dirs: ["work", "empty"] } },
  );

  await store.load();
  assert.deepEqual(store.get(), { status: "failed", message: "读不到笔记文件夹" });

  fail = false;
  await store.load();
  assert.equal(store.get().status, "ready");
  assert.deepEqual([...store.treeState().folders], ["work", "empty"]);
});

test("forgetFolders 移除已删目录及其子目录与折叠状态，保留前缀相同的兄弟目录", async () => {
  const cache = cacheOf([]);
  const store = createLibraryStore(cache, () => NOW, undefined, async () => ({
    ok: true,
    data: { dirs: ["工作", "工作/会议", "工作/会议/子", "工作备份", "学习"] },
  }));
  await store.load();
  store.collapseAll();
  assert.deepEqual([...store.treeState().folders].sort(), [
    "学习",
    "工作",
    "工作/会议",
    "工作/会议/子",
    "工作备份",
  ]);

  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  store.forgetFolders(["工作"]);
  assert.deepEqual(store.treeState().folders, ["工作备份", "学习"]);
  assert.deepEqual([...store.treeState().collapsed].sort(), ["学习", "工作备份"]);
  assert.equal(store.treeState().folders.includes("工作/会议"), false);
  assert.equal(notified, 1);

  store.forgetFolders(["工作"]);
  store.forgetFolders([]);
  assert.equal(notified, 1);
});

test("并发 refreshFolders 以最新发起的请求为准，旧回包不覆盖新目录列表", async () => {
  const gates: { resolve: (value: Outcome<ListFoldersData>) => void }[] = [];
  const cache = cacheOf([]);
  const store = createLibraryStore(cache, () => NOW, undefined, () =>
    new Promise<Outcome<ListFoldersData>>((resolve) => {
      gates.push({ resolve });
    }),
  );
  const loading = store.load();
  gates[0]!.resolve({ ok: true, data: { dirs: ["work"] } });
  await loading;
  const first = store.refreshFolders();
  const second = store.refreshFolders();
  gates[2]!.resolve({ ok: true, data: { dirs: ["work", "最新"] } });
  assert.equal((await second).ok, true);
  assert.deepEqual([...store.treeState().folders], ["work", "最新"]);

  gates[1]!.resolve({ ok: true, data: { dirs: ["work", "旧"] } });
  await first;
  assert.deepEqual([...store.treeState().folders], ["work", "最新"]);
});
