import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../shared/call.ts";
import type { ListData, Note } from "../shared/types.ts";
import { createCache } from "./cache.ts";
import type { CacheChange } from "./cache.ts";
import { createEvents } from "./events.ts";
import type { EventSource } from "./events.ts";

function note(path: string, title = path, overrides: Partial<Note> = {}): Note {
  return {
    id: `id-${path}`,
    title,
    path,
    tags: [],
    body: "",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function listOf(notes: Note[], gen = 1): Outcome<ListData> {
  return { ok: true, data: { gen, notes } };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

test("载入后按 path 建索引，all 给出全部，订阅收到一次 load 通知", async () => {
  const h = genHolder();
  const cache = createCache(async () => listOf([note("日记/一.md"), note("二.md")]), h.get);
  const changes: string[] = [];
  cache.subscribe((change) => {
    changes.push(change.kind);
  });

  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: true, data: undefined });
  assert.equal(cache.all().length, 2);
  assert.equal(cache.get("日记/一.md")?.title, "日记/一.md");
  assert.equal(cache.get("没有这篇.md"), undefined);
  assert.deepEqual(changes, ["load"]);
});

test("重新载入是整份替换：磁盘上没了的篇不会留在副本里", async () => {
  let notes = [note("一.md"), note("二.md")];
  const cache = createCache(async () => listOf(notes), () => 1);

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
  const cache = createCache(
    async () =>
      fail ? { ok: false, code: 2003, message: "读不到笔记" } : listOf([note("一.md")]),
    () => 1,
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
  const gate = deferred<Outcome<ListData>>();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    return gate.promise;
  }, () => 1);

  const first = cache.load();
  const second = cache.load();
  assert.equal(calls, 1);

  gate.resolve(listOf([note("一.md")]));
  const outcomes = await Promise.all([first, second]);

  assert.deepEqual(outcomes[0], { ok: true, data: undefined });
  assert.deepEqual(outcomes[1], { ok: true, data: undefined });
  assert.equal(cache.all().length, 1);
});

test("List 响应的库代际不匹配时丢弃，不覆盖当前副本", async () => {
  const h = genHolder(1);
  const gate = deferred<Outcome<ListData>>();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    if (calls === 1) {
      return Promise.resolve(listOf([note("一.md")], 1));
    }
    return gate.promise;
  }, h.get);

  await cache.load();
  h.set(2);
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });
  const pending = cache.load();
  // 旧会话（gen=1）的迟到响应在 gen 已变为 2 后到达：丢弃且不通知。
  gate.resolve(listOf([note("旧.md")], 1));
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(cache.all().length, 1);
  assert.equal(cache.get("一.md")?.path, "一.md");
  assert.equal(notified, 0);
});

test("旧代际 List 迟到时不阻塞新会话的请求，也不覆盖新会话结果", async () => {
  const h = genHolder(1);
  const firstGate = deferred<Outcome<ListData>>();
  const secondGate = deferred<Outcome<ListData>>();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    return calls === 1 ? firstGate.promise : secondGate.promise;
  }, h.get);

  const oldLoad = cache.load();
  h.set(2);
  const newLoad = cache.load();
  assert.equal(calls, 2);

  secondGate.resolve(listOf([note("B.md", "B", { body: "B正文" })], 2));
  assert.deepEqual(await newLoad, { ok: true, data: undefined });
  assert.equal(cache.get("B.md")?.body, "B正文");

  firstGate.resolve(listOf([note("A.md", "A", { body: "A正文" })], 1));
  assert.equal((await oldLoad).ok, false);
  assert.equal(cache.get("A.md"), undefined);
  assert.equal(cache.get("B.md")?.body, "B正文");
});

test("空库的 {gen, notes: []} 是一份空副本，不是失败", async () => {
  const cache = createCache(async () => listOf([]), () => 1);
  const outcome = await cache.load();

  assert.deepEqual(outcome, { ok: true, data: undefined });
  assert.deepEqual(cache.all(), []);
});

test("形状不对或缺少 gen 的 List 响应按失败处理，不覆盖已有副本", async () => {
  let bad = false;
  const cache = createCache(async (): Promise<Outcome<ListData>> => {
    if (!bad) {
      return listOf([note("一.md")]);
    }
    return {
      ok: true,
      data: { notes: [] } as unknown as ListData,
    };
  }, () => 1);
  await cache.load();
  bad = true;

  for (const payload of [
    null,
    [],
    { gen: 1, notes: null },
    { gen: 1, notes: [{ id: "n1", path: "一.md" }] },
  ]) {
    const local = createCache(async () => ({
      ok: true,
      data: payload as unknown as ListData,
    }), () => 1);
    const outcome = await local.load();
    assert.equal(outcome.ok, false);
    assert.deepEqual(local.all(), []);
  }

  const outcome = await cache.load();
  assert.equal(outcome.ok, false);
  assert.equal(cache.get("一.md")?.id, "id-一.md");
});

test("乐观正文只进显示层：confirmed 保持已确认正文，只按令牌撤本次乐观副本", async () => {
  const first = note("一.md", "一", { id: "n1", body: "V1", mtime: 111 });
  const cache = createCache(async () => listOf([first]), () => 1);
  await cache.load();

  const token1 = cache.setOptimistic("一.md", "n1", "D1");
  assert.notEqual(token1, null);
  assert.equal(cache.get("一.md")?.body, "D1");
  assert.equal(cache.all()[0]?.body, "D1");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.body, "V1");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.mtime, 111);

  // 已确认元数据更新保留显示层的乐观正文。
  cache.replace({ ...first, title: "改名", mtime: 222 });
  assert.equal(cache.get("一.md")?.title, "改名");
  assert.equal(cache.get("一.md")?.body, "D1");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.body, "V1");

  const token2 = cache.setOptimistic("一.md", "n1", "D2");
  assert.notEqual(token2, null);
  cache.clearOptimistic(token1!);
  assert.equal(cache.get("一.md")?.body, "D2", "旧令牌不能撤掉后来的乐观副本");
  cache.clearOptimistic(token2!);
  assert.equal(cache.get("一.md")?.body, "V1");
  assert.equal(cache.get("一.md")?.title, "改名");
});

test("退订后不再收到通知", async () => {
  const cache = createCache(async () => listOf([note("一.md")]), () => 1);
  let notified = 0;
  const off = cache.subscribe(() => {
    notified += 1;
  });

  off();
  await cache.load();

  assert.equal(notified, 0);
});

test("getTarget 按路径和 id 精确取：同 id 多份各取各的，不按 id 回退", async () => {
  const first = note("一.md", "一", { id: "same", body: "甲" });
  const second = note("二.md", "二", { id: "same", body: "乙" });
  const cache = createCache(async () => listOf([first, second]), () => 1);
  await cache.load();

  assert.equal(cache.getTarget({ id: "same", path: "一.md" })?.body, "甲");
  assert.equal(cache.getTarget({ id: "same", path: "二.md" })?.body, "乙");
  assert.equal(cache.getTarget({ id: "same", path: "三.md" }), undefined);
  assert.equal(cache.getTarget({ id: "other", path: "一.md" }), undefined);
});

test("replace 只更新同路径副本；不按 id 找旧路径，也不动同 id 其他路径", async () => {
  const first = note("一.md", "一", { id: "same" });
  const second = note("二.md", "二", { id: "same" });
  const cache = createCache(async () => listOf([first, second]), () => 1);
  await cache.load();

  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });
  cache.replace({ ...second, body: "只改第二篇" });
  cache.replace({ ...first, path: "新路径.md", body: "不在路径上" });

  assert.equal(cache.get("一.md")?.body, "");
  assert.equal(cache.get("二.md")?.body, "只改第二篇");
  assert.equal(cache.get("新路径.md"), undefined);
  assert.equal(cache.all().length, 2);
  assert.equal(notified, 1);
});

test("rename 必须显式旧路径→新路径：只移除旧路径，同 id 另一份保留", async () => {
  const first = note("旧标题.md", "一", { id: "same" });
  const second = note("另一份.md", "二", { id: "same" });
  const cache = createCache(async () => listOf([first, second]), () => 1);
  await cache.load();
  const changes: { kind: string; previousPath?: string; path?: string }[] = [];
  cache.subscribe((change) => changes.push(change));

  cache.rename("旧标题.md", { ...first, path: "新标题.md", title: "新标题" });

  assert.equal(cache.get("旧标题.md"), undefined);
  assert.equal(cache.get("新标题.md")?.title, "新标题");
  assert.equal(cache.get("另一份.md")?.id, "same");
  assert.equal(cache.all().length, 2);
  assert.deepEqual(changes, [{ kind: "move", previousPath: "旧标题.md", path: "新标题.md" }]);
});

test("rename 不删除旧路径上已经换成其他 id 的副本", async () => {
  const cache = createCache(async () => listOf([note("一.md", "一", { id: "old" })]), () => 1);
  await cache.load();

  cache.rename("一.md", note("新.md", "新", { id: "new" }));

  assert.equal(cache.get("一.md")?.id, "old");
  assert.equal(cache.get("新.md")?.id, "new");
  assert.equal(cache.all().length, 2);
});

test("remove 只在指定路径与 id 都对上时移除，同 id 另一份保留", async () => {
  const first = note("一.md", "一", { id: "same" });
  const second = note("二.md", "二", { id: "same" });
  const cache = createCache(async () => listOf([first, second]), () => 1);
  await cache.load();
  let notified = 0;
  cache.subscribe(() => {
    notified += 1;
  });

  assert.equal(cache.remove("一.md", "other"), false);
  assert.equal(cache.remove("一.md", "same"), true);
  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.getTarget({ id: "same", path: "二.md" })?.id, "same");
  assert.equal(cache.all().length, 1);
  assert.equal(notified, 1);
});

test("全库标签候选按篇去重计数、trim 跳过空白，并随路径副本更新", async () => {
  const first = note("一.md", "一", { tags: [" 日记 ", "家", "日记", ""] });
  const second = note("二.md", "二", { tags: ["读书", "日记", "  "] });
  const third = note("三.md", "三", { tags: ["家", "日记"] });
  const cache = createCache(async () => listOf([first, second, third]), () => 1);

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

  cache.add(note("四.md", "四", { tags: ["新标签", "新标签"] }));
  cache.remove("二.md", second.id);
  assert.deepEqual(cache.tagCandidates(), [
    { tag: "新标签", count: 2 },
    { tag: "家", count: 1 },
    { tag: "日记", count: 1 },
  ]);
});

test("List 加载期间已应用的 add/replace/rename/remove 在旧快照落地后重放，快照后只通知一次", async () => {
  const first = note("一.md", "一", { id: "n1" });
  const second = note("二.md", "二", { id: "n2" });
  const third = note("三.md", "三", { id: "n3" });
  const gate = deferred<Outcome<ListData>>();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    return calls === 1 ? Promise.resolve(listOf([first, second, third])) : gate.promise;
  }, () => 1);
  await cache.load();

  const changes: CacheChange[] = [];
  cache.subscribe((change) => changes.push(change));
  const loading = cache.load();
  cache.add(note("四.md", "四", { id: "n4", body: "新增" }));
  cache.replace(note("二.md", "二", { id: "n2", body: "二改" }));
  cache.rename("三.md", note("五.md", "五", { id: "n3", body: "三新" }));
  cache.remove("一.md", "n1");
  const notifiedBeforeSnapshot = changes.length;

  gate.resolve(listOf([first, second, third]));
  await loading;

  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.get("二.md")?.body, "二改");
  assert.equal(cache.get("三.md"), undefined);
  assert.equal(cache.get("四.md")?.body, "新增");
  assert.equal(cache.get("五.md")?.body, "三新");
  assert.equal(changes.length - notifiedBeforeSnapshot, 1);
  assert.deepEqual(changes.at(-1), { kind: "load" });
});

test("加载期间 replace 修改的路径即使旧快照缺该路径也按事件结果保留", async () => {
  const original = note("一.md", "一", { id: "n1", body: "旧" });
  const gate = deferred<Outcome<ListData>>();
  let calls = 0;
  const cache = createCache(() => {
    calls += 1;
    return calls === 1 ? Promise.resolve(listOf([original])) : gate.promise;
  }, () => 1);
  await cache.load();

  const loading = cache.load();
  cache.replace(note("一.md", "一", { id: "n1", body: "改" }));
  gate.resolve(listOf([]));
  await loading;

  assert.equal(cache.get("一.md")?.body, "改");
});

test("订阅建立后新库第一条真实事件在 List 加载期间也能应用，旧快照不覆盖它", async () => {
  let listener: ((payload: unknown) => void) | null = null;
  const source: EventSource = {
    on(next) {
      listener = next;
      return () => {
        listener = null;
      };
    },
  };
  const gate = deferred<Outcome<ListData>>();
  const cache = createCache(() => gate.promise, () => 2);
  const applied: string[] = [];
  const events = createEvents(cache, source, () => 2);
  const off = events.start({
    hasDraft: () => false,
    onApplied: (change) => applied.push(change.kind),
  });
  const loading = cache.load();

  const fresh = note("新.md", "新", { id: "n9", body: "新库第一条" });
  listener!({ kind: "added", gen: 2, path: "新.md", note: fresh });
  assert.deepEqual(applied, ["added"]);
  assert.deepEqual(cache.get("新.md"), fresh);

  gate.resolve(listOf([], 2));
  await loading;
  assert.deepEqual(cache.get("新.md"), fresh);

  const updated = note("新.md", "新", { id: "n9", body: "后来的事件" });
  listener!({ kind: "updated", gen: 2, path: "新.md", note: updated });
  assert.equal(cache.get("新.md")?.body, "后来的事件");
  off();
});

test("tagCandidates 重复读取返回同一缓存结果，乐观正文与未变标签的元数据更新不使其失效", async () => {
  const first = note("一.md", "一", { tags: ["日记", "家"] });
  const second = note("二.md", "二", { tags: ["日记"] });
  const cache = createCache(async () => listOf([first, second]), () => 1);
  await cache.load();

  const initial = cache.tagCandidates();
  assert.strictEqual(cache.tagCandidates(), initial);
  assert.deepEqual(initial, [
    { tag: "日记", count: 2 },
    { tag: "家", count: 1 },
  ]);

  const token = cache.setOptimistic("一.md", first.id, "乐观正文");
  assert.notEqual(token, null);
  assert.strictEqual(cache.tagCandidates(), initial);
  cache.clearOptimistic(token!);
  assert.strictEqual(cache.tagCandidates(), initial);

  cache.replace({ ...first, title: "改标题", body: "改正文" });
  assert.strictEqual(cache.tagCandidates(), initial);
  assert.deepEqual(cache.tagCandidates(), initial);
});

test("标签变化或笔记集合变化后标签候选更新且不残留旧标签", async () => {
  const first = note("一.md", "一", { tags: ["旧独有", "共用"] });
  const second = note("二.md", "二", { tags: ["共用"] });
  let notes = [first, second];
  const cache = createCache(async () => listOf(notes), () => 1);
  await cache.load();

  const initial = cache.tagCandidates();
  assert.deepEqual(initial, [
    { tag: "旧独有", count: 1 },
    { tag: "共用", count: 2 },
  ]);

  cache.replace({ ...first, tags: ["新独有", "共用"] });
  const changed = cache.tagCandidates();
  assert.notStrictEqual(changed, initial);
  assert.deepEqual(changed, [
    { tag: "新独有", count: 1 },
    { tag: "共用", count: 2 },
  ]);
  assert.equal(changed.some((candidate) => candidate.tag === "旧独有"), false);

  cache.add(note("三.md", "三", { tags: ["新增"] }));
  const added = cache.tagCandidates();
  assert.equal(added.some((candidate) => candidate.tag === "新增"), true);
  assert.deepEqual(added.find((candidate) => candidate.tag === "共用"), { tag: "共用", count: 2 });

  cache.rename("三.md", note("三改.md", "三改", { id: "id-三.md", tags: ["改名"] }));
  const renamed = cache.tagCandidates();
  assert.deepEqual(renamed, [
    { tag: "新独有", count: 1 },
    { tag: "共用", count: 2 },
    { tag: "改名", count: 1 },
  ]);
  assert.equal(renamed.some((candidate) => candidate.tag === "新增"), false);

  cache.remove("三改.md", "id-三.md");
  const removed = cache.tagCandidates();
  assert.deepEqual(
    removed.map((candidate) => candidate.tag),
    ["新独有", "共用"],
  );
  assert.equal(removed.some((candidate) => candidate.tag === "改名"), false);

  notes = [note("四.md", "四", { tags: ["重新载入"] })];
  await cache.load();
  assert.deepEqual(cache.tagCandidates(), [{ tag: "重新载入", count: 1 }]);
});
