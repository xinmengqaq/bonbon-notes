import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../shared/call.ts";
import type { Note } from "../shared/types.ts";
import { createCache } from "./cache.ts";
import { createMutations } from "./mutation.ts";
import type { MutationRequests } from "./mutation.ts";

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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

async function loadedCache(initial: Note[]) {
  const cache = createCache(async () => ({ ok: true, data: initial }));
  await cache.load();
  return cache;
}

/** 用例只覆盖自己关心的请求；漏调的请求会当场炸，不会被当成成功。 */
function requests(overrides: Partial<MutationRequests> = {}): MutationRequests {
  const unused = async (): Promise<never> => {
    throw new Error("这个用例不该调这个请求");
  };
  return {
    save: unused,
    updateMeta: unused,
    create: unused,
    duplicate: unused,
    remove: unused,
    ...overrides,
  };
}

test("先改副本让界面立刻看到，请求带回原 mtime", async () => {
  const cache = await loadedCache([note()]);
  const gate = deferred<Outcome<Note>>();
  let seen: { id: string; body: string; baseMtime: number } | null = null;
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        seen = input;
        return gate.promise;
      },
    }),
  );

  const pending = mutations.saveBody("n1", "新正文");

  assert.equal(cache.getById("n1")?.body, "新正文");
  assert.deepEqual(seen, { id: "n1", body: "新正文", baseMtime: 111 });

  gate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  const outcome = await pending;

  assert.equal(outcome.ok, true);
  assert.equal(cache.getById("n1")?.mtime, 222);
});

test("成功后用响应 Note 换副本：正文、mtime、更新时间都跟着后端走", async () => {
  const cache = await loadedCache([note()]);
  const saved = note({
    body: "新正文",
    mtime: 222,
    updated: "2026-12-13T10:00:00Z",
    tags: ["日记"],
  });
  const mutations = createMutations(cache, requests({ save: async () => ({ ok: true, data: saved }) }));

  const outcome = await mutations.saveBody("n1", "新正文");

  assert.equal(outcome.ok, true);
  assert.deepEqual(cache.getById("n1"), saved);
});

test("失败把副本改回去，并把失败原样交给调用方", async () => {
  const cache = await loadedCache([note()]);
  const failure: Outcome<Note> = { ok: false, code: 2004, message: "被别的程序改过" };
  const mutations = createMutations(cache, requests({ save: async () => failure }));

  const outcome = await mutations.saveBody("n1", "写不进去的正文");

  assert.deepEqual(outcome, failure);
  assert.equal(cache.getById("n1")?.body, "旧正文");
  assert.equal(cache.getById("n1")?.mtime, 111);
});

test("副本里没有这篇：不发请求，返回失败", async () => {
  const cache = await loadedCache([note()]);
  let calls = 0;
  const mutations = createMutations(
    cache,
    requests({
      save: async () => {
        calls += 1;
        return { ok: true, data: note() };
      },
    }),
  );

  const outcome = await mutations.saveBody("没有这篇", "正文");

  assert.equal(outcome.ok, false);
  assert.equal(calls, 0);
});

test("响应形状不对：不假装保存成功，副本回滚", async () => {
  const cache = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      save: async () => ({
        ok: true,
        data: null as unknown as Note,
      }),
    }),
  );

  const outcome = await mutations.saveBody("n1", "新正文");

  assert.equal(outcome.ok, false);
  assert.equal(cache.getById("n1")?.body, "旧正文");
});

test("UpdateMeta 成功：用响应 Note 换副本，路径、标题、mtime 以后端为准", async () => {
  const cache = await loadedCache([note()]);
  const renamed = note({ title: "新标题", path: "新标题.md", mtime: 222 });
  let seen: { id: string; title?: string; tags?: string[] } | null = null;
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async (input) => {
        seen = input;
        return { ok: true, data: renamed };
      },
    }),
  );

  const outcome = await mutations.updateMeta({ id: "n1", title: "新标题", tags: ["日记"] });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, { id: "n1", title: "新标题", tags: ["日记"] });
  assert.deepEqual(cache.getById("n1"), renamed);
  assert.equal(cache.get("一.md"), undefined);
});

test("UpdateMeta 失败：不改副本，失败原样返回", async () => {
  const cache = await loadedCache([note()]);
  const before = cache.getById("n1");
  const failure: Outcome<Note> = { ok: false, code: 1002, message: "给这一页起个名字" };
  const mutations = createMutations(cache, requests({ updateMeta: async () => failure }));

  const outcome = await mutations.updateMeta({ id: "n1", title: "" });

  assert.deepEqual(outcome, failure);
  assert.deepEqual(cache.getById("n1"), before);
});

test("UpdateMeta 响应形状不对：不换副本，返回失败", async () => {
  const cache = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({ ok: true, data: { id: "n1", path: "新标题.md" } as unknown as Note }),
    }),
  );

  const outcome = await mutations.updateMeta({ id: "n1", title: "新标题" });

  assert.equal(outcome.ok, false);
  assert.equal(cache.getById("n1")?.path, "一.md");
  assert.equal(cache.getById("n1")?.title, "一");
});

test("Create 成功：标题、标签与封面原样交给请求，响应 Note 插进副本", async () => {
  const cache = await loadedCache([note()]);
  const created = note({
    id: "n2",
    title: "新的一页",
    path: "新的一页.md",
    body: "",
    tags: ["春"],
    cover: "covers/n2-abc.png",
  });
  let seen: { title: string; tags: string[]; cover?: { data: string } } | null = null;
  const mutations = createMutations(
    cache,
    requests({
      create: async (input) => {
        seen = input;
        return { ok: true, data: created };
      },
    }),
  );

  const outcome = await mutations.create({
    title: "新的一页",
    tags: ["春"],
    cover: { data: "QUJD" },
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, { title: "新的一页", tags: ["春"], cover: { data: "QUJD" } });
  assert.deepEqual(cache.getById("n2"), created);
  assert.equal(cache.all().length, 2);
});

test("Create 响应形状不对：返回失败，不插进副本", async () => {
  const cache = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      create: async () => ({
        ok: true,
        data: { id: "n2", path: "新的一页.md" } as unknown as Note,
      }),
    }),
  );

  const outcome = await mutations.create({ title: "新的一页", tags: [] });

  assert.equal(outcome.ok, false);
  assert.equal(cache.all().length, 1);
  assert.equal(cache.get("新的一页.md"), undefined);
});

test("Duplicate 成功：响应里的副本插进目录，不动原来那篇", async () => {
  const cache = await loadedCache([note()]);
  const copy = note({ id: "n2", title: "一 (2)", path: "一 (2).md", body: "旧正文" });
  let seen: string | null = null;
  const mutations = createMutations(
    cache,
    requests({
      duplicate: async (id) => {
        seen = id;
        return { ok: true, data: copy };
      },
    }),
  );

  const outcome = await mutations.duplicate("n1");

  assert.equal(outcome.ok, true);
  assert.equal(seen, "n1");
  assert.deepEqual(cache.getById("n2"), copy);
  assert.equal(cache.getById("n1")?.path, "一.md");
  assert.equal(cache.all().length, 2);
});

test("Duplicate 响应形状不对：返回失败，不插进副本", async () => {
  const cache = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      duplicate: async () => ({ ok: true, data: { id: "n2", path: "一 (2).md" } as unknown as Note }),
    }),
  );

  const outcome = await mutations.duplicate("n1");

  assert.equal(outcome.ok, false);
  assert.equal(cache.all().length, 1);
});

test("Delete 和同一篇的保存排队：保存先落地，删除成功后才从副本移除", async () => {
  const cache = await loadedCache([note()]);
  const saveGate = deferred<Outcome<Note>>();
  const calls: string[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        calls.push(`save:${input.baseMtime}`);
        return saveGate.promise;
      },
      remove: async (id) => {
        calls.push(`remove:${id}`);
        return { ok: true, data: null };
      },
    }),
  );

  const saving = mutations.saveBody("n1", "新正文");
  const removing = mutations.remove("n1");

  assert.deepEqual(calls, ["save:111"]);
  assert.equal(cache.getById("n1")?.body, "新正文");

  saveGate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  const removed = await removing;

  assert.equal((await saving).ok, true);
  assert.deepEqual(calls, ["save:111", "remove:n1"]);
  assert.equal(removed.ok, true);
  assert.equal(cache.getById("n1"), undefined);
  assert.equal(cache.all().length, 0);
});

test("Delete 失败：副本不动，失败原样返回", async () => {
  const cache = await loadedCache([note()]);
  const before = cache.getById("n1");
  const failure: Outcome<unknown> = { ok: false, code: 5002, message: "没法移进系统回收站" };
  const mutations = createMutations(cache, requests({ remove: async () => failure }));

  const outcome = await mutations.remove("n1");

  assert.deepEqual(outcome, failure);
  assert.deepEqual(cache.getById("n1"), before);
  assert.equal(cache.all().length, 1);
});

test("同一篇的改名排在保存后面：保存先跑，改名拿保存后的副本", async () => {
  const cache = await loadedCache([note()]);
  const saveGate = deferred<Outcome<Note>>();
  const metaGate = deferred<Outcome<Note>>();
  const calls: string[] = [];
  let metaInput: { id: string; title?: string } | null = null;
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        calls.push(`save:${input.baseMtime}`);
        return saveGate.promise;
      },
      updateMeta: (input) => {
        calls.push("meta");
        metaInput = input;
        return metaGate.promise;
      },
    }),
  );

  const saving = mutations.saveBody("n1", "新正文");
  const renaming = mutations.updateMeta({ id: "n1", title: "新标题" });

  assert.deepEqual(calls, ["save:111"]);
  saveGate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  await saving;
  await settle();

  assert.deepEqual(calls, ["save:111", "meta"]);
  assert.deepEqual(metaInput, { id: "n1", title: "新标题" });

  metaGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", body: "新正文", mtime: 333 }) });
  const outcome = await renaming;

  assert.equal(outcome.ok, true);
  assert.equal(cache.getById("n1")?.path, "新标题.md");
  assert.equal(cache.getById("n1")?.mtime, 333);
});

test("改名先跑时，排队的保存轮到它才取路径与 mtime", async () => {
  const cache = await loadedCache([note()]);
  const metaGate = deferred<Outcome<Note>>();
  const saveGate = deferred<Outcome<Note>>();
  const seen: { input: { id: string; body: string; baseMtime: number } | null } = { input: null };
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        seen.input = input;
        return saveGate.promise;
      },
      updateMeta: () => metaGate.promise,
    }),
  );

  const renaming = mutations.updateMeta({ id: "n1", title: "新标题" });
  const saving = mutations.saveBody("n1", "新正文");

  // 排队不改界面：正文在调用时就已经在副本里。
  assert.equal(cache.getById("n1")?.body, "新正文");
  assert.equal(seen.input, null);

  metaGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", mtime: 222 }) });
  await renaming;
  await settle();

  assert.deepEqual(seen.input, { id: "n1", body: "新正文", baseMtime: 222 });

  saveGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", body: "新正文", mtime: 333 }) });
  await saving;

  assert.equal(cache.getById("n1")?.path, "新标题.md");
  assert.equal(cache.getById("n1")?.body, "新正文");
  assert.equal(cache.getById("n1")?.mtime, 333);
});

test("保存失败回滚不覆盖已经改好的标题与路径", async () => {
  const cache = await loadedCache([note()]);
  const metaGate = deferred<Outcome<Note>>();
  const saveGate = deferred<Outcome<Note>>();
  const mutations = createMutations(
    cache,
    requests({
      save: () => saveGate.promise,
      updateMeta: () => metaGate.promise,
    }),
  );

  const renaming = mutations.updateMeta({ id: "n1", title: "新标题" });
  const saving = mutations.saveBody("n1", "新正文");

  metaGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", mtime: 222 }) });
  await renaming;
  await settle();

  saveGate.resolve({ ok: false, code: 2004, message: "被别的程序改过" });
  const outcome = await saving;

  assert.equal(outcome.ok, false);
  assert.equal(cache.getById("n1")?.title, "新标题");
  assert.equal(cache.getById("n1")?.path, "新标题.md");
  assert.equal(cache.getById("n1")?.body, "旧正文");
  assert.equal(cache.getById("n1")?.mtime, 222);
});
