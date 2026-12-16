import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../shared/call.ts";
import type { Note } from "../shared/types.ts";
import { createCache } from "./cache.ts";

function note(path: string, title = path): Note {
  return {
    id: `id-${path}`,
    title,
    path,
    tags: [],
    body: "",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 0,
  };
}

function deferred(): { promise: Promise<Outcome<Note[]>>; resolve: (value: Outcome<Note[]>) => void } {
  let resolve!: (value: Outcome<Note[]>) => void;
  const promise = new Promise<Outcome<Note[]>>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("载入后按 path 建索引，all 给出全部，订阅收到一次通知", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("日记/一.md"), note("二.md")] }));
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: true, data: undefined });
  assert.equal(cache.all().length, 2);
  assert.equal(cache.get("日记/一.md")?.title, "日记/一.md");
  assert.equal(cache.get("没有这篇.md"), undefined);
  assert.equal(notified, 1);
});

test("重新载入是整份替换：磁盘上没了的篇不会留在副本里", async () => {
  let notes = [note("一.md"), note("二.md")];
  const cache = createCache(async () => ({ ok: true, data: notes }));

  await cache.load();
  notes = [note("二.md")];
  await cache.load();

  assert.deepEqual(
    cache.all().map((n) => n.path),
    ["二.md"],
  );
});

test("载入失败保留上一份副本，失败原样交给调用方", async () => {
  let fail = false;
  const cache = createCache(async () =>
    fail ? { ok: false, code: 2003, message: "读不到笔记" } : { ok: true, data: [note("一.md")] },
  );
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  await cache.load();
  fail = true;
  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: false, code: 2003, message: "读不到笔记" });
  assert.equal(cache.all().length, 1);
  assert.equal(notified, 1);
});

test("并发载入共用同一次请求", async () => {
  const gate = deferred();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    return gate.promise;
  });

  const first = cache.load();
  const second = cache.load();
  assert.equal(calls, 1);

  gate.resolve({ ok: true, data: [note("一.md")] });
  const outcomes = await Promise.all([first, second]);

  assert.deepEqual(outcomes[0], { ok: true, data: undefined });
  assert.deepEqual(outcomes[1], { ok: true, data: undefined });
  assert.equal(cache.all().length, 1);
});

test("桥把空库编成 [] 时是一份空副本，不是失败", async () => {
  const cache = createCache(async () => ({ ok: true, data: [] }));
  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: true, data: undefined });
  assert.deepEqual(cache.all(), []);
});

test("形状不对的 data 当空库处理，不抛异常", async () => {
  const cache = createCache(async () => ({ ok: true, data: null as unknown as Note[] }));
  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: true, data: undefined });
  assert.deepEqual(cache.all(), []);
});

test("退订后不再收到通知", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("一.md")] }));
  let notified = 0;
  const off = cache.subscribe(() => {
    notified += 1;
  });

  off();
  await cache.load();

  assert.equal(notified, 0);
});

test("按 id 取得到，替换按路径换掉正文并通知订阅者", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("一.md"), note("二.md")] }));
  await cache.load();

  const before = cache.getById("id-一.md");
  assert.equal(before?.path, "一.md");

  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });
  cache.replace({ ...before!, body: "新正文", mtime: 42 });

  assert.equal(cache.get("一.md")?.body, "新正文");
  assert.equal(cache.get("一.md")?.mtime, 42);
  assert.equal(cache.get("二.md")?.body, "");
  assert.equal(notified, 1);
});

test("路径变了：替换按 id 找到旧路径，不留重复副本", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("旧标题.md")] }));
  await cache.load();

  cache.replace({ ...cache.get("旧标题.md")!, path: "新标题.md" });

  assert.equal(cache.get("旧标题.md"), undefined);
  assert.equal(cache.getById("id-旧标题.md")?.path, "新标题.md");
  assert.equal(cache.all().length, 1);
});

test("重复 id 不丢笔记：两篇都留在副本里，替换只动路径对应的那篇", async () => {
  const first = { ...note("一.md"), id: "same" };
  const second = { ...note("二.md"), id: "same" };
  const cache = createCache(async () => ({ ok: true, data: [first, second] }));
  await cache.load();

  assert.equal(cache.all().length, 2);
  cache.replace({ ...second, body: "只改第二篇" });

  assert.equal(cache.get("一.md")?.body, "");
  assert.equal(cache.get("二.md")?.body, "只改第二篇");
});

test("removeById 删掉这篇并通知订阅者", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("一.md"), note("二.md")] }));
  await cache.load();
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  assert.equal(cache.removeById("id-一.md"), true);
  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.get("二.md")?.title, "二.md");
  assert.equal(cache.getById("id-一.md"), undefined);
  assert.equal(cache.all().length, 1);
  assert.equal(notified, 1);
});

test("removeById 未知 id 返回 false，不通知订阅者", async () => {
  const cache = createCache(async () => ({ ok: true, data: [note("一.md")] }));
  await cache.load();
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  assert.equal(cache.removeById("没有这篇"), false);
  assert.equal(cache.all().length, 1);
  assert.equal(notified, 0);
});

test("add 按路径放进副本：重复 id 的另一篇不会被挤掉", async () => {
  const first = { ...note("一.md"), id: "same" };
  const cache = createCache(async () => ({ ok: true, data: [first] }));
  await cache.load();
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  const second = { ...note("二.md"), id: "same", body: "二" };
  cache.add(second);

  assert.equal(cache.all().length, 2);
  assert.equal(cache.get("二.md")?.body, "二");
  assert.equal(cache.getById("same")?.path, "一.md");
  assert.equal(notified, 1);
});

test("remove 只在路径上是这篇 id 时删，不误删同 id 的另一篇", async () => {
  const first = { ...note("一.md"), id: "same" };
  const second = { ...note("二.md"), id: "same" };
  const cache = createCache(async () => ({ ok: true, data: [first, second] }));
  await cache.load();
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  assert.equal(cache.remove("一.md", "other"), false);
  assert.equal(cache.remove("一.md", "same"), true);
  assert.equal(cache.getById("same")?.path, "二.md");
  assert.equal(cache.all().length, 1);
  assert.equal(notified, 1);
});

test("全库标签候选按篇去重计数、trim 跳过空白，并随副本更新", async () => {
  const first = { ...note("一.md"), tags: [" 日记 ", "家", "日记", ""] };
  const second = { ...note("二.md"), tags: ["读书", "日记", "  "] };
  const third = { ...note("三.md"), tags: ["家", "日记"] };
  const cache = createCache(async () => ({ ok: true, data: [first, second, third] }));

  await cache.load();
  assert.deepEqual(cache.tagCandidates(), [
    { tag: "日记", count: 3 },
    { tag: "家", count: 2 },
    { tag: "读书", count: 1 },
  ]);

  cache.replace({ ...first, tags: ["新标签"] });
  assert.deepEqual(cache.tagCandidates(), [
    { tag: "新标签", count: 1 },
    { tag: "读书", count: 1 },
    { tag: "日记", count: 2 },
    { tag: "家", count: 1 },
  ]);

  cache.add({ ...note("四.md"), tags: ["新标签", "新标签"] });
  cache.removeById(second.id);
  assert.deepEqual(cache.tagCandidates(), [
    { tag: "新标签", count: 2 },
    { tag: "家", count: 1 },
    { tag: "日记", count: 1 },
  ]);
});
