import assert from "node:assert/strict";
import { test } from "node:test";
import type { NoteRefInput, MetaInput, SaveInput } from "../generated/mygo.ts";
import type { Outcome } from "../shared/call.ts";
import { noteKey, parseNoteKey, targetOfNote } from "../shared/target.ts";
import type { Note, NoteTarget } from "../shared/types.ts";
import { createNoteActions, removeNote, runLibraryMenuAction } from "../app/actions/index.ts";
import { createAutosaveStore } from "../features/autosave/store.ts";
import { createEditorStore } from "../features/editor/store.ts";
import { createFormStore } from "../features/form/store.ts";
import { createWorkspaceStore } from "../features/workspace/store.ts";
import { createCache } from "./cache.ts";
import { createMutations } from "./mutation.ts";
import type { MutationRequests } from "./mutation.ts";
import type { SelectionItem } from "../features/library/selection.ts";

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

function target(value: Note = note()): NoteTarget {
  return targetOfNote(value);
}

function deferred<T>() {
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

async function loadedCache(initial: Note[], gen = 1) {
  let current = gen;
  const cache = createCache(
    async () => ({ ok: true, data: { gen: current, notes: [...initial] } }),
    () => current,
  );
  await cache.load();
  return {
    cache,
    gen: () => current,
    setGen: (next: number) => {
      current = next;
    },
  };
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

test("先改捕获目标路径的副本让界面立刻看到，请求带捕获路径、原 mtime 与会话代际", async () => {
  const { cache } = await loadedCache([note()]);
  const gate = deferred<Outcome<Note>>();
  let seen: SaveInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        seen = input;
        return gate.promise;
      },
    }),
    () => 7,
  );

  const pending = mutations.saveBody(target(), "新正文");

  assert.equal(cache.get("一.md")?.body, "新正文");
  assert.deepEqual(seen, {
    id: "n1",
    path: "一.md",
    body: "新正文",
    baseMtime: 111,
    gen: 7,
  });

  gate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  const outcome = await pending;

  assert.equal(outcome.ok, true);
  assert.equal(cache.get("一.md")?.mtime, 222);
});

test("同 id 两份文件：保存目标 a 只改 a，不按 id 回退到第一条匹配或误改 b", async () => {
  const first = note({ id: "same", path: "a.md", body: "a旧" });
  const second = note({ id: "same", path: "b.md", body: "b旧" });
  const { cache } = await loadedCache([first, second]);
  let seen: SaveInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seen = input;
        return {
          ok: true,
          data: note({ id: "same", path: input.path, body: input.body, mtime: 222 }),
        };
      },
    }),
  );

  const outcome = await mutations.saveBody(target(second), "b新");

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, {
    id: "same",
    path: "b.md",
    body: "b新",
    baseMtime: 111,
    gen: 1,
  });
  assert.equal(cache.get("b.md")?.body, "b新");
  assert.equal(cache.get("a.md")?.body, "a旧");
});

test("旧目标路径消失而同 id 幸存另一份：保存不发请求、不改幸存副本", async () => {
  const first = note({ id: "same", path: "a.md", body: "a旧" });
  const second = note({ id: "same", path: "b.md", body: "b旧" });
  const { cache } = await loadedCache([first, second]);
  let calls = 0;
  const mutations = createMutations(
    cache,
    requests({
      save: async () => {
        calls += 1;
        return { ok: true, data: second };
      },
    }),
  );
  const oldA = target(first);
  cache.remove("a.md", "same");

  const outcome = await mutations.saveBody(oldA, "旧a草稿");

  assert.equal(outcome.ok, false);
  assert.equal(calls, 0);
  assert.equal(cache.get("b.md")?.body, "b旧");
  assert.equal(cache.get("b.md")?.mtime, 111);
});

test("成功后用响应 Note 精确换副本：正文、mtime、更新时间都跟着后端走", async () => {
  const { cache } = await loadedCache([note()]);
  const saved = note({
    body: "新正文",
    mtime: 222,
    updated: "2026-12-13T10:00:00Z",
    tags: ["日记"],
  });
  const mutations = createMutations(cache, requests({ save: async () => ({ ok: true, data: saved }) }));

  const outcome = await mutations.saveBody(target(), "新正文");

  assert.equal(outcome.ok, true);
  assert.deepEqual(cache.get("一.md"), saved);
});

test("失败把捕获目标路径的副本改回去，并把失败原样交给调用方", async () => {
  const { cache } = await loadedCache([note()]);
  const failure: Outcome<Note> = { ok: false, code: 2004, message: "被别的程序改过" };
  const mutations = createMutations(cache, requests({ save: async () => failure }));

  const outcome = await mutations.saveBody(target(), "写不进去的正文");

  assert.deepEqual(outcome, failure);
  assert.equal(cache.get("一.md")?.body, "旧正文");
  assert.equal(cache.get("一.md")?.mtime, 111);
});

test("副本里没有这篇：不发请求，返回失败", async () => {
  const { cache } = await loadedCache([note()]);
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

  const outcome = await mutations.saveBody({ id: "没有这篇", path: "没有.md", baseMtime: 111 }, "正文");

  assert.equal(outcome.ok, false);
  assert.equal(calls, 0);
});

test("响应形状不对：不假装保存成功，副本回滚", async () => {
  const { cache } = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      save: async () => ({
        ok: true,
        data: null as unknown as Note,
      }),
    }),
  );

  const outcome = await mutations.saveBody(target(), "新正文");

  assert.equal(outcome.ok, false);
  assert.equal(cache.get("一.md")?.body, "旧正文");
});

test("UpdateMeta 成功：用响应 Note 精确更新旧目标路径，路径变化走显式迁移，不传正文", async () => {
  const { cache } = await loadedCache([note()]);
  const renamed = note({ title: "新标题", path: "新标题.md", mtime: 222 });
  let seen: MetaInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async (input) => {
        seen = input;
        return { ok: true, data: renamed };
      },
    }),
  );

  const outcome = await mutations.updateMeta(target(), {
    title: "新标题",
    tags: ["日记"],
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, {
    id: "n1",
    path: "一.md",
    baseMtime: 111,
    gen: 1,
    title: "新标题",
    tags: ["日记"],
  });
  assert.equal("body" in (seen as object), false);
  assert.equal(cache.get("一.md"), undefined);
  assert.deepEqual(cache.get("新标题.md"), renamed);
});

test("UpdateMeta 同 id 其他路径不受影响", async () => {
  const first = note({ id: "same", path: "a.md", title: "a" });
  const second = note({ id: "same", path: "b.md", title: "b" });
  const { cache } = await loadedCache([first, second]);
  const renamed = note({ id: "same", path: "c.md", title: "a2" });
  const mutations = createMutations(
    cache,
    requests({ updateMeta: async () => ({ ok: true, data: renamed }) }),
  );

  await mutations.updateMeta(target(first), { title: "a2" });

  assert.equal(cache.get("a.md"), undefined);
  assert.equal(cache.get("c.md")?.id, "same");
  assert.equal(cache.get("b.md")?.title, "b");
});

test("UpdateMeta 失败：不改副本，失败原样返回", async () => {
  const { cache } = await loadedCache([note()]);
  const before = cache.get("一.md");
  const failure: Outcome<Note> = { ok: false, code: 1002, message: "给这一页起个名字" };
  const mutations = createMutations(cache, requests({ updateMeta: async () => failure }));

  const outcome = await mutations.updateMeta(target(), { title: "" });

  assert.deepEqual(outcome, failure);
  assert.deepEqual(cache.get("一.md"), before);
});

test("UpdateMeta 响应形状不对：不换副本，返回失败", async () => {
  const { cache } = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({ ok: true, data: { id: "n1", path: "新标题.md" } as unknown as Note }),
    }),
  );

  const outcome = await mutations.updateMeta(target(), { title: "新标题" });

  assert.equal(outcome.ok, false);
  assert.equal(cache.get("一.md")?.title, "一");
  assert.equal(cache.get("新标题.md"), undefined);
});

test("Create 成功：带会话代际与空目标字段，响应 Note 按路径插进副本", async () => {
  const { cache } = await loadedCache([note()]);
  const created = note({
    id: "n2",
    title: "新的一页",
    path: "新的一页.md",
    body: "",
    tags: ["春"],
    cover: "covers/n2-abc.png",
  });
  let seen: MetaInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      create: async (input) => {
        seen = input;
        return { ok: true, data: created };
      },
    }),
    () => 3,
  );

  const outcome = await mutations.create({
    title: "新的一页",
    tags: ["春"],
    cover: { data: "QUJD" },
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, {
    id: "",
    title: "新的一页",
    tags: ["春"],
    cover: { data: "QUJD" },
    path: "",
    baseMtime: 0,
    gen: 3,
  });
  assert.deepEqual(cache.get("新的一页.md"), created);
  assert.equal(cache.all().length, 2);
});

test("Create 响应形状不对：返回失败，不插进副本", async () => {
  const { cache } = await loadedCache([note()]);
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

test("Duplicate 成功：响应里的副本按路径插进目录，同 id 的原文件保留", async () => {
  const first = note({ id: "same", path: "a.md", body: "源" });
  const { cache } = await loadedCache([first]);
  const copy = note({ id: "same", title: "一 (2)", path: "a (2).md", body: "源" });
  let seen: NoteRefInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      duplicate: async (input) => {
        seen = input;
        return { ok: true, data: copy };
      },
    }),
  );

  const outcome = await mutations.duplicate(target(first));

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, { id: "same", path: "a.md", baseMtime: 111, gen: 1 });
  assert.deepEqual(cache.get("a (2).md"), copy);
  assert.equal(cache.get("a.md")?.body, "源");
  assert.equal(cache.all().length, 2);
});

test("Duplicate 响应形状不对：返回失败，不插进副本", async () => {
  const { cache } = await loadedCache([note()]);
  const mutations = createMutations(
    cache,
    requests({
      duplicate: async () => ({ ok: true, data: { id: "n2", path: "一 (2).md" } as unknown as Note }),
    }),
  );

  const outcome = await mutations.duplicate(target());

  assert.equal(outcome.ok, false);
  assert.equal(cache.all().length, 1);
});

test("Delete 和同一目标的保存排队：保存先落地，删除成功后才按目标路径移除", async () => {
  const { cache } = await loadedCache([note()]);
  const saveGate = deferred<Outcome<Note>>();
  const calls: string[] = [];
  let removeInput: NoteRefInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      save: (input) => {
        calls.push(`save:${input.path}:${input.baseMtime}`);
        return saveGate.promise;
      },
      remove: async (input) => {
        calls.push(`remove:${input.path}:${input.id}`);
        removeInput = input;
        return { ok: true, data: null };
      },
    }),
  );

  const saving = mutations.saveBody(target(), "新正文");
  const removing = mutations.remove(target());

  assert.deepEqual(calls, ["save:一.md:111"]);
  assert.equal(cache.get("一.md")?.body, "新正文");

  saveGate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  const removed = await removing;

  assert.equal((await saving).ok, true);
  assert.deepEqual(calls, ["save:一.md:111", "remove:一.md:n1"]);
  assert.deepEqual(removeInput, { id: "n1", path: "一.md", baseMtime: 222, gen: 1 });
  assert.equal(removed.ok, true);
  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.all().length, 0);
});

test("旧删除确认目标在外部删除后仍带旧路径发起，失败时不动同 id 幸存副本", async () => {
  const first = note({ id: "same", path: "a.md", body: "a" });
  const second = note({ id: "same", path: "b.md", body: "b" });
  const { cache } = await loadedCache([first, second]);
  const oldConfirm = target(first);
  // 外部删除 a 后，页面只保留了旧确认框的目标快照。
  cache.remove("a.md", "same");
  let seen: NoteRefInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      remove: async (input) => {
        seen = input;
        return { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" };
      },
    }),
  );

  const outcome = await mutations.remove(oldConfirm);

  assert.equal(outcome.ok, false);
  assert.deepEqual(seen, { id: "same", path: "a.md", baseMtime: 111, gen: 1 });
  assert.equal(cache.get("b.md")?.body, "b");
  assert.equal(cache.get("b.md")?.mtime, 111);
});

test("Delete 只移除被删路径，同 id 另一份保留；失败副本不动", async () => {
  const first = note({ id: "same", path: "a.md" });
  const second = note({ id: "same", path: "b.md" });
  const { cache } = await loadedCache([first, second]);
  const before = cache.get("b.md");
  const failure: Outcome<unknown> = { ok: false, code: 5002, message: "没法移进系统回收站" };
  const mutations = createMutations(cache, requests({ remove: async () => failure }));

  const outcome = await mutations.remove(target(first));

  assert.deepEqual(outcome, failure);
  assert.deepEqual(cache.get("a.md"), first);
  assert.deepEqual(cache.get("b.md"), before);

  const okMutations = createMutations(cache, requests({ remove: async () => ({ ok: true, data: null }) }));
  await okMutations.remove(target(first));
  assert.equal(cache.get("a.md"), undefined);
  assert.deepEqual(cache.get("b.md"), before);
});

test("同一目标的改名排在保存后面：保存先跑，改名拿保存后的版本", async () => {
  const { cache } = await loadedCache([note()]);
  const saveGate = deferred<Outcome<Note>>();
  const metaGate = deferred<Outcome<Note>>();
  const calls: string[] = [];
  let metaInput: MetaInput | null = null;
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

  const saving = mutations.saveBody(target(), "新正文");
  const renaming = mutations.updateMeta(target(), { title: "新标题" });

  assert.deepEqual(calls, ["save:111"]);
  saveGate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  await saving;
  await settle();

  assert.deepEqual(calls, ["save:111", "meta"]);
  assert.deepEqual(metaInput, {
    id: "n1",
    path: "一.md",
    baseMtime: 222,
    gen: 1,
    title: "新标题",
  });

  metaGate.resolve({
    ok: true,
    data: note({ title: "新标题", path: "新标题.md", body: "新正文", mtime: 333 }),
  });
  const outcome = await renaming;

  assert.equal(outcome.ok, true);
  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.get("新标题.md")?.path, "新标题.md");
  assert.equal(cache.get("新标题.md")?.mtime, 333);
});

test("改名先跑时，排队的保存轮到它才用改名响应的新路径与 mtime", async () => {
  const { cache } = await loadedCache([note()]);
  const metaGate = deferred<Outcome<Note>>();
  const saveGate = deferred<Outcome<Note>>();
  const seen: { input: SaveInput | null } = { input: null };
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

  const renaming = mutations.updateMeta(target(), { title: "新标题" });
  const saving = mutations.saveBody(target(), "新正文");

  // 排队不改界面：正文在调用时就已经在副本里。
  assert.equal(cache.get("一.md")?.body, "新正文");
  assert.equal(seen.input, null);

  metaGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", mtime: 222 }) });
  await renaming;
  await settle();

  assert.deepEqual(seen.input, {
    id: "n1",
    path: "新标题.md",
    body: "新正文",
    baseMtime: 222,
    gen: 1,
  });

  saveGate.resolve({
    ok: true,
    data: note({ title: "新标题", path: "新标题.md", body: "新正文", mtime: 333 }),
  });
  await saving;

  assert.equal(cache.get("一.md"), undefined);
  assert.equal(cache.get("新标题.md")?.path, "新标题.md");
  assert.equal(cache.get("新标题.md")?.body, "新正文");
  assert.equal(cache.get("新标题.md")?.mtime, 333);
});

test("保存失败回滚不覆盖已经改好的标题与路径", async () => {
  const { cache } = await loadedCache([note()]);
  const metaGate = deferred<Outcome<Note>>();
  const saveGate = deferred<Outcome<Note>>();
  const mutations = createMutations(
    cache,
    requests({
      save: () => saveGate.promise,
      updateMeta: () => metaGate.promise,
    }),
  );

  const renaming = mutations.updateMeta(target(), { title: "新标题" });
  const saving = mutations.saveBody(target(), "新正文");

  metaGate.resolve({ ok: true, data: note({ title: "新标题", path: "新标题.md", mtime: 222 }) });
  await renaming;
  await settle();

  saveGate.resolve({ ok: false, code: 2004, message: "被别的程序改过" });
  const outcome = await saving;

  assert.equal(outcome.ok, false);
  assert.equal(cache.get("新标题.md")?.title, "新标题");
  assert.equal(cache.get("新标题.md")?.body, "旧正文");
  assert.equal(cache.get("新标题.md")?.mtime, 222);
});

test("迟到旧代际保存回包不能覆盖新会话副本", async () => {
  const a = note({ body: "A正文", mtime: 111 });
  const b = note({ body: "B正文", mtime: 555 });
  let cacheGen = 1;
  const cache = createCache(
    async () => ({ ok: true, data: { gen: cacheGen, notes: [cacheGen === 1 ? a : b] } }),
    () => cacheGen,
  );
  await cache.load();
  const gate = deferred<Outcome<Note>>();
  const mutations = createMutations(
    cache,
    requests({
      save: () => gate.promise,
    }),
    () => cacheGen,
  );

  const pending = mutations.saveBody(target(a), "A新正文");
  assert.equal(cache.get("一.md")?.body, "A新正文");

  // 会话切到 B 并重载同 id 同路径的 B 笔记。
  cacheGen = 2;
  await cache.load();
  assert.equal(cache.get("一.md")?.body, "B正文");

  gate.resolve({ ok: true, data: note({ body: "A响应", mtime: 999 }) });
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(cache.get("一.md")?.body, "B正文");
  assert.equal(cache.get("一.md")?.mtime, 555);
});

test("迟到旧代际删除回包不能移除新会话同路径副本", async () => {
  const a = note({ body: "A正文" });
  const b = note({ body: "B正文", mtime: 555 });
  let cacheGen = 2;
  const cache = createCache(
    async () => ({ ok: true, data: { gen: cacheGen, notes: [cacheGen === 2 ? a : b] } }),
    () => cacheGen,
  );
  await cache.load();
  const gate = deferred<Outcome<unknown>>();
  const mutations = createMutations(
    cache,
    requests({ remove: () => gate.promise }),
    () => cacheGen,
  );

  const pending = mutations.remove(target(a));

  cacheGen = 3;
  await cache.load();
  assert.equal(cache.get("一.md")?.body, "B正文");

  gate.resolve({ ok: true, data: null });
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(cache.get("一.md")?.body, "B正文");
});

test("旧页签/旧菜单捕获的版本或路径原样发给后端拒绝，不改成缓存最新版本也不命中同 id 幸存副本", async () => {
  const first = note({ id: "same", path: "a.md", body: "a正文", mtime: 111 });
  const second = note({ id: "same", path: "b.md", body: "b正文", mtime: 222 });
  const { cache } = await loadedCache([first, second]);
  const oldTarget = target(first);

  // 同路径同 id 的副本被外部更新到新版本，但旧页签仍拿着旧版本目标。
  cache.replace({ ...first, body: "外部更新", mtime: 333 });
  const seenSaves: SaveInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seenSaves.push(input);
        return { ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" };
      },
      duplicate: async (input) => {
        seenSaves.push({
          id: input.id,
          path: input.path,
          body: "",
          baseMtime: input.baseMtime,
          gen: input.gen,
        });
        return { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" };
      },
    }),
  );

  const saved = await mutations.saveBody(oldTarget, "旧页签草稿");
  assert.equal(saved.ok, false);
  assert.deepEqual(seenSaves[0], {
    id: "same",
    path: "a.md",
    body: "旧页签草稿",
    baseMtime: 111,
    gen: 1,
  });
  // 因为目标版本已过期，不把旧页签草稿乐观写进新版本副本。
  assert.equal(cache.get("a.md")?.body, "外部更新");
  assert.equal(cache.get("a.md")?.mtime, 333);

  // 旧 a 被外部删除后，旧菜单的复制仍带 a 的旧路径与版本，不落到同 id 的 b 上。
  cache.remove("a.md", "same");
  const duplicated = await mutations.duplicate(oldTarget);
  assert.equal(duplicated.ok, false);
  assert.deepEqual(seenSaves[1], {
    id: "same",
    path: "a.md",
    body: "",
    baseMtime: 111,
    gen: 1,
  });
  assert.equal(cache.get("b.md")?.body, "b正文");
  assert.equal(cache.get("b.md")?.mtime, 222);
});

function sessionStores(
  cache: ReturnType<typeof createCache>,
  mutations: ReturnType<typeof createMutations>,
) {
  const editor = createEditorStore(cache);
  const workspace = createWorkspaceStore();
  const autosave = createAutosaveStore({
    save: (givenTarget, body) => mutations.saveBody(givenTarget, body),
    draftOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? null : editor.bodyOf(ref);
    },
    savedOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? undefined : cache.getTarget(ref)?.body;
    },
    titleOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? "" : (cache.getTarget(ref)?.title ?? "");
    },
  });
  return { editor, workspace, autosave };
}

test("本地保存/元数据更新成功后旧快照解析到新版本；外部更新使旧映射失效，旧快照仍 2004", async () => {
  const initial = note({ mtime: 111 });
  const { cache } = await loadedCache([initial]);
  let disk = note({ mtime: 111 });
  const seenSaves: SaveInput[] = [];
  const seenMetas: MetaInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seenSaves.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, body: input.body, mtime: 222 };
        return { ok: true, data: disk };
      },
      updateMeta: async (input) => {
        seenMetas.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, title: input.title ?? disk.title, mtime: 333 };
        return { ok: true, data: disk };
      },
    }),
  );
  const oldTarget = target(note({ mtime: 111 }));

  const saved = await mutations.saveBody(oldTarget, "本地保存的正文");
  assert.equal(saved.ok, true);
  assert.equal(seenSaves[0]?.baseMtime, 111);
  assert.equal(mutations.resolveTarget(oldTarget).baseMtime, 222);

  const meta = await mutations.updateMeta(oldTarget, { title: "本地改标题" });
  assert.equal(meta.ok, true);
  assert.equal(seenMetas[0]?.baseMtime, 222);
  assert.equal(mutations.resolveTarget(oldTarget).baseMtime, 333);

  // 外部改动发生在本地成功之后：缓存推进使旧映射失效，旧快照退回原版本并被后端拒绝。
  disk = { ...disk, body: "外部正文", mtime: 444 };
  cache.replace({ ...disk });
  const stale = await mutations.updateMeta(oldTarget, { title: "旧表单" });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 2004);
  assert.equal(seenMetas[1]?.baseMtime, 111);
  assert.equal(cache.get("一.md")?.body, "外部正文");
  assert.equal(cache.get("一.md")?.mtime, 444);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);

  // 外部更新后的新快照版本更高，不能被较旧的本地映射降级。
  const fresh = { id: "n1", path: "一.md", baseMtime: 444 };
  assert.deepEqual(mutations.resolveTarget(fresh), fresh);
});

test("本地映射按会话代际隔离：换代际后旧已推进快照不再解析", async () => {
  const h = await loadedCache([note({ mtime: 111 })], 1);
  const mutations = createMutations(
    h.cache,
    requests({
      save: async (input) => ({
        ok: true,
        data: note({ body: input.body, mtime: 222 }),
      }),
    }),
    h.gen,
  );
  const oldTarget = target(note({ mtime: 111 }));
  await mutations.saveBody(oldTarget, "新正文");
  assert.equal(mutations.resolveTarget(oldTarget).baseMtime, 222);

  h.setGen(2);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);
});

test("本地改名把旧路径快照迁移到新路径/版本，删除成功后清除映射且同 id 另一份不动", async () => {
  const first = note({ id: "same", path: "a.md", body: "a" });
  const second = note({ id: "same", path: "b.md", body: "b" });
  const { cache } = await loadedCache([first, second]);
  const seenDuplicates: NoteRefInput[] = [];
  const seenRemoves: NoteRefInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({
        ok: true,
        data: note({ id: "same", path: "c.md", title: "新标题", body: "a", mtime: 222 }),
      }),
      duplicate: async (input) => {
        seenDuplicates.push({ ...input });
        return {
          ok: true,
          data: note({ id: "same", path: "c (2).md", body: "a", mtime: 222 }),
        };
      },
      remove: async (input) => {
        seenRemoves.push({ ...input });
        return { ok: true, data: null };
      },
    }),
  );
  const oldA = target(first);
  await mutations.updateMeta(oldA, { title: "新标题" });

  const migrated = { id: "same", path: "c.md", baseMtime: 222 };
  assert.deepEqual(mutations.resolveTarget(oldA), migrated);
  assert.equal(cache.get("b.md")?.body, "b");

  const duplicated = await mutations.duplicate(oldA);
  assert.equal(duplicated.ok, true);
  assert.deepEqual(seenDuplicates[0], {
    id: "same",
    path: "c.md",
    baseMtime: 222,
    gen: 1,
  });

  const removed = await mutations.remove(oldA);
  assert.equal(removed.ok, true);
  assert.deepEqual(seenRemoves[0], {
    id: "same",
    path: "c.md",
    baseMtime: 222,
    gen: 1,
  });
  assert.equal(cache.get("c.md"), undefined);
  assert.equal(cache.get("b.md")?.body, "b");
  assert.equal(cache.get("c (2).md")?.id, "same");
  assert.deepEqual(mutations.resolveTarget(oldA), oldA);
  assert.deepEqual(mutations.resolveTarget(migrated), migrated);
});

test("Create 支持带正文一次提交，标题/标签/封面/正文都进同一个请求", async () => {
  const { cache } = await loadedCache([note()]);
  let seen: MetaInput | null = null;
  const created = note({ id: "n2", title: "草稿", path: "草稿.md", body: "本地草稿" });
  const mutations = createMutations(
    cache,
    requests({
      create: async (input) => {
        seen = input;
        return { ok: true, data: created };
      },
    }),
    () => 2,
  );

  const outcome = await mutations.create({
    title: "草稿",
    tags: ["春"],
    cover: { data: "QUJD" },
    body: "本地草稿",
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(seen, {
    id: "",
    title: "草稿",
    tags: ["春"],
    cover: { data: "QUJD" },
    body: "本地草稿",
    path: "",
    baseMtime: 0,
    gen: 2,
  });
  assert.deepEqual(cache.get("草稿.md"), created);
});

test("UpdateMeta 响应正文与确认基线不同：不推进版本/路径/缓存，交给冲突态", async () => {
  const initial = note({ body: "V1", mtime: 111 });
  const { cache } = await loadedCache([initial]);
  const conflicts: { target: NoteTarget; disk: Note }[] = [];
  const diskV2 = note({
    title: "新标题",
    path: "新标题.md",
    body: "外部 V2",
    mtime: 222,
  });
  const mutations = createMutations(
    cache,
    requests({ updateMeta: async () => ({ ok: true, data: diskV2 }) }),
    () => 1,
    { onMetaConflict: (target, disk) => conflicts.push({ target, disk }) },
  );
  const oldTarget = target(initial);

  const outcome = await mutations.updateMeta(oldTarget, { title: "新标题", tags: ["x"] });

  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.code : 0, 2004);
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0]?.target, oldTarget);
  assert.equal(conflicts[0]?.disk.body, "外部 V2");
  assert.deepEqual(cache.confirmed({ id: "n1", path: "一.md" }), initial);
  assert.deepEqual(cache.get("一.md"), initial);
  assert.equal(cache.get("新标题.md"), undefined);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);
});

test("UpdateMeta 目标不一致也进入冲突态，不换副本", async () => {
  const initial = note();
  const { cache } = await loadedCache([initial]);
  const conflicts: Note[] = [];
  const wrong = note({ id: "other", path: "一.md", body: "旧正文", mtime: 222 });
  const mutations = createMutations(
    cache,
    requests({ updateMeta: async () => ({ ok: true, data: wrong }) }),
    () => 1,
    { onMetaConflict: (_target, disk) => conflicts.push(disk) },
  );

  const outcome = await mutations.updateMeta(target(initial), { tags: ["x"] });

  assert.equal(outcome.ok, false);
  assert.equal(conflicts.length, 1);
  assert.equal(cache.get("一.md")?.id, "n1");
  assert.equal(cache.get("一.md")?.mtime, 111);
});

test("已有未解决冲突时：元数据响应成功也不能推进版本或清掉冲突，SaveBody 不发旧基线", async () => {
  const initial = note({ mtime: 111 });
  const { cache } = await loadedCache([initial]);
  const conflicts: Note[] = [];
  let saveCalls = 0;
  let metaCalls = 0;
  const mutations = createMutations(
    cache,
    requests({
      save: async () => {
        saveCalls += 1;
        return { ok: true, data: note({ mtime: 222 }) };
      },
      updateMeta: async () => {
        metaCalls += 1;
        return { ok: true, data: note({ title: "改标签", mtime: 222 }) };
      },
    }),
    () => 1,
    {
      hasConflict: () => true,
      onMetaConflict: (_target, disk) => conflicts.push(disk),
    },
  );
  const oldTarget = target(initial);

  const meta = await mutations.updateMeta(oldTarget, { tags: ["x"] });
  assert.equal(meta.ok, false);
  assert.equal(meta.ok === false ? meta.code : 0, 2004);
  assert.equal(metaCalls, 0);
  assert.equal(conflicts.length, 0);
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.mtime, 111);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);

  const saved = await mutations.saveBody(oldTarget, "旧基线草稿");
  assert.equal(saved.ok, false);
  assert.equal(saveCalls, 0);
});

test("并发保存失败只撤本次乐观副本：更晚的乐观正文不被回退", async () => {
  const { cache } = await loadedCache([note({ body: "旧", mtime: 111 })]);
  const first = deferred<Outcome<Note>>();
  const second = deferred<Outcome<Note>>();
  let calls = 0;
  const mutations = createMutations(
    cache,
    requests({
      save: async () => {
        calls += 1;
        return calls === 1 ? first.promise : second.promise;
      },
    }),
  );

  const saving1 = mutations.saveBody(target(), "D1");
  const saving2 = mutations.saveBody(target(), "D2");
  assert.equal(cache.get("一.md")?.body, "D2");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.body, "旧");

  first.resolve({ ok: false, code: 2002, message: "写不进去" });
  await saving1;
  assert.equal(cache.get("一.md")?.body, "D2", "第一次失败不能撤掉更晚的乐观副本");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.body, "旧");

  second.resolve({ ok: true, data: note({ body: "D2", mtime: 222 }) });
  await saving2;
  assert.equal(cache.get("一.md")?.body, "D2");
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.mtime, 222);
});

test("真实模块组合：表单打开捕获旧版本，自动保存成功后提交用新版本成功", async () => {
  const initial = note({ mtime: 111, body: "旧正文" });
  const { cache } = await loadedCache([initial]);
  let disk = note({ mtime: 111, body: "旧正文" });
  const seenSaves: SaveInput[] = [];
  const seenMetas: MetaInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seenSaves.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, body: input.body, mtime: 222 };
        return { ok: true, data: disk };
      },
      updateMeta: async (input) => {
        seenMetas.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, title: input.title ?? disk.title, mtime: 333 };
        return { ok: true, data: disk };
      },
    }),
  );
  const { editor, autosave } = sessionStores(cache, mutations);
  const form = createFormStore(mutations.create, mutations.updateMeta, undefined, mutations.resolveTarget);
  const openedNote = cache.get("一.md")!;
  const captured = targetOfNote(openedNote);
  form.open(openedNote, captured);

  editor.setBody({ id: "n1", path: "一.md" }, "自动保存的新正文");
  autosave.saveNow(noteKey(captured), captured);
  await settle();
  assert.equal(seenSaves.length, 1);
  assert.equal(seenSaves[0]?.baseMtime, 111);
  assert.equal(mutations.resolveTarget(captured).baseMtime, 222);

  form.setTitle("表单新标题");
  const submitted = await form.submit();

  assert.notEqual(submitted, null);
  assert.deepEqual(submitted?.previousTarget, {
    id: "n1",
    path: "一.md",
    baseMtime: 222,
  });
  assert.equal(seenMetas.length, 1);
  assert.deepEqual(seenMetas[0], {
    id: "n1",
    path: "一.md",
    baseMtime: 222,
    gen: 1,
    title: "表单新标题",
    tags: [],
  });
  assert.equal(cache.get("一.md")?.title, "表单新标题");
  assert.equal(cache.get("一.md")?.mtime, 333);
});

test("真实模块组合：删除确认捕获旧目标，自动保存成功后确认删除用新版本成功", async () => {
  const initial = note({ mtime: 111, body: "旧正文" });
  const { cache } = await loadedCache([initial]);
  let disk = note({ mtime: 111, body: "旧正文" });
  const seenSaves: SaveInput[] = [];
  const seenRemoves: NoteRefInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seenSaves.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, body: input.body, mtime: 222 };
        return { ok: true, data: disk };
      },
      remove: async (input) => {
        seenRemoves.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        return { ok: true, data: null };
      },
    }),
  );
  const { editor, workspace, autosave } = sessionStores(cache, mutations);
  const captured = targetOfNote(cache.get("一.md")!);
  workspace.open({ id: "n1", path: "一.md" });

  editor.setBody({ id: "n1", path: "一.md" }, "自动保存后删除");
  autosave.saveNow(noteKey(captured), captured);
  await settle();
  assert.equal(seenSaves.length, 1);
  assert.equal(seenSaves[0]?.baseMtime, 111);

  let left = 0;
  const failures: string[] = [];
  await removeNote(captured, {
    api: { remove: mutations.remove, resolveTarget: mutations.resolveTarget },
    autosave,
    editor,
    workspace,
    leaveEditor: () => {
      left += 1;
    },
    prepareBody: () => {},
    reportFailure: (title) => failures.push(title),
  });

  assert.deepEqual(failures, []);
  assert.deepEqual(seenRemoves, [
    { id: "n1", path: "一.md", baseMtime: 222, gen: 1 },
  ]);
  assert.equal(cache.get("一.md"), undefined);
  assert.deepEqual(workspace.get().tabs, []);
  assert.equal(editor.hasDraft({ id: "n1", path: "一.md" }), false);
  assert.equal(left, 1);
});

test("真实模块组合：菜单动作捕获旧目标，自动保存成功后编辑/复制到剪贴板/删除及目录菜单都使用新目标", async () => {
  const initial = note({ mtime: 111, body: "旧正文" });
  const { cache } = await loadedCache([initial]);
  let disk = note({ mtime: 111, body: "旧正文" });
  const seenSaves: SaveInput[] = [];
  const seenDuplicates: NoteRefInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      save: async (input) => {
        seenSaves.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        disk = { ...disk, body: input.body, mtime: 222 };
        return { ok: true, data: disk };
      },
      duplicate: async (input) => {
        seenDuplicates.push({ ...input });
        if (input.baseMtime !== disk.mtime) {
          return { ok: false, code: 2004, message: "被别的程序改过" };
        }
        return {
          ok: true,
          data: note({ id: "n1", path: "副本.md", body: "旧正文", mtime: 222 }),
        };
      },
    }),
  );
  const { editor, autosave } = sessionStores(cache, mutations);
  const captured = targetOfNote(cache.get("一.md")!);
  editor.setBody({ id: "n1", path: "一.md" }, "自动保存正文");
  autosave.saveNow(noteKey(captured), captured);
  await settle();
  assert.equal(seenSaves.length, 1);

  const opened: NoteTarget[] = [];
  const requested: NoteTarget[] = [];
  const failures: string[] = [];
  const actions = createNoteActions({
    api: {
      cache,
      duplicate: mutations.duplicate,
      resolveTarget: mutations.resolveTarget,
    },
    form: {
      open: (_note, givenTarget) => {
        opened.push(givenTarget);
      },
    },
    reportFailure: (title) => failures.push(title),
    requestDelete: (givenTarget) => requested.push(givenTarget),
  });
  const freshTarget = { id: "n1", path: "一.md", baseMtime: 222 };

  await actions.table.run("edit", { target: captured });
  assert.deepEqual(opened, [freshTarget]);
  await actions.table.run("duplicate", { target: captured });
  assert.equal(seenDuplicates.length, 1);
  assert.equal(seenDuplicates[0]?.baseMtime, 222);
  await actions.table.run("delete", { target: captured });
  assert.deepEqual(requested, [freshTarget]);

  const copied: (readonly SelectionItem[])[] = [];
  await runLibraryMenuAction(
    "copy",
    { kind: "note", target: captured },
    {
      api: {
        revealItem: async () => ({ ok: true, data: null }),
        openWorkspaceFolder: async () => ({ ok: true, data: null }),
      },
      actions: actions.table,
      reportFailure: (title) => failures.push(title),
      writeClipboard: async () => {},
      requestCopy: (items) => copied.push(items),
    },
  );
  assert.equal(seenDuplicates.length, 1);
  assert.deepEqual(copied, [[{ kind: "note", id: "n1", path: "一.md" }]]);
  assert.deepEqual(failures, []);
});

test("本地改名后旧路径重建同 id 同 mtime：旧快照不再跨路径写到新路径", async () => {
  const first = note({ id: "same", path: "a.md", body: "a", mtime: 111 });
  const { cache } = await loadedCache([first]);
  const seenSaves: SaveInput[] = [];
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({
        ok: true,
        data: note({ id: "same", path: "b.md", title: "改名", body: "a", mtime: 222 }),
      }),
      save: async (input) => {
        seenSaves.push({ ...input });
        return {
          ok: true,
          data: note({ id: input.id, path: input.path, body: input.body, mtime: 333 }),
        };
      },
    }),
  );
  const oldA = target(first);
  await mutations.updateMeta(oldA, { title: "改名" });
  assert.equal(mutations.resolveTarget(oldA).path, "b.md");

  // 外部把 b.md 复制/改名回 a.md（同 id 同 mtime）：旧路径重新成为该身份的确认副本。
  const restored = note({
    id: "same",
    path: "a.md",
    title: "a",
    body: "外部副本",
    mtime: 222,
  });
  cache.add(restored);
  assert.deepEqual(mutations.resolveTarget(oldA), oldA);

  const editedA = { id: "same", path: "a.md", baseMtime: 222 };
  const outcome = await mutations.saveBody(editedA, "编辑a.md");

  assert.equal(outcome.ok, true);
  assert.equal(seenSaves[0]?.path, "a.md");
  assert.equal(cache.get("a.md")?.body, "编辑a.md");
  assert.equal(cache.get("b.md")?.body, "a");
});

test("外部同 mtime 更新映射路径即使旧映射失效，旧快照不解析到新路径", async () => {
  const first = note({ id: "same", path: "a.md", body: "a", mtime: 111 });
  const { cache } = await loadedCache([first]);
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({
        ok: true,
        data: note({ id: "same", path: "b.md", title: "改名", body: "a", mtime: 222 }),
      }),
    }),
  );
  const oldA = target(first);
  await mutations.updateMeta(oldA, { title: "改名" });
  assert.equal(mutations.resolveTarget(oldA).path, "b.md");

  // 外部只把 b.md 改成同 mtime 的另一个版本：旧路径 a 的映射也要失效。
  cache.replace(
    note({ id: "same", path: "b.md", title: "改名", body: "外部同版本", mtime: 222 }),
  );
  assert.deepEqual(mutations.resolveTarget(oldA), oldA);
});

test("重载使旧路径映射失效；外部恢复更旧 mtime 后旧快照写回原路径而不是被旧映射压制", async () => {
  const first = note({ id: "same", path: "a.md", body: "a", mtime: 111 });
  const notes = [first];
  const cache = createCache(
    async () => ({ ok: true, data: { gen: 1, notes: notes.map((item) => ({ ...item })) } }),
    () => 1,
  );
  await cache.load();
  let seenSave: SaveInput | null = null;
  const mutations = createMutations(
    cache,
    requests({
      updateMeta: async () => ({
        ok: true,
        data: note({ id: "same", path: "b.md", title: "改名", body: "a", mtime: 222 }),
      }),
      save: async (input) => {
        seenSave = { ...input };
        return {
          ok: true,
          data: note({ id: input.id, path: input.path, body: input.body, mtime: 333 }),
        };
      },
    }),
  );
  const oldA = target(first);
  await mutations.updateMeta(oldA, { title: "改名" });
  assert.equal(mutations.resolveTarget(oldA).path, "b.md");

  // 重载后磁盘仍有 b.md：整库快照仍使旧的 a→b 映射失效。
  notes[0] = note({ id: "same", path: "b.md", title: "改名", body: "a", mtime: 222 });
  await cache.load();
  assert.deepEqual(mutations.resolveTarget(oldA), oldA);

  // 外部把 a.md 恢复为更旧 mtime：旧快照必须带原路径与原版本写回 a，而不是旧映射的 b。
  notes[0] = note({ id: "same", path: "a.md", body: "外部旧版本", mtime: 111 });
  await cache.load();
  const outcome = await mutations.saveBody(oldA, "原路径编辑");

  assert.equal(outcome.ok, true);
  assert.deepEqual(seenSave, {
    id: "same",
    path: "a.md",
    body: "原路径编辑",
    baseMtime: 111,
    gen: 1,
  });
  assert.equal(cache.get("a.md")?.body, "原路径编辑");
  assert.equal(cache.get("a.md")?.mtime, 333);
  assert.equal(cache.get("b.md"), undefined);
});

test("SaveBody 成功回包前已有外部事件推进缓存：不覆盖新版本、不推进目标版本，返回 2004 并交给根层", async () => {
  const initial = note({ body: "V1", mtime: 111 });
  const { cache } = await loadedCache([initial]);
  const gate = deferred<Outcome<Note>>();
  const conflicts: { target: NoteTarget; disk: Note | null }[] = [];
  const mutations = createMutations(
    cache,
    requests({ save: () => gate.promise }),
    () => 1,
    { onConflict: (given, disk) => conflicts.push({ target: given, disk }) },
  );
  const oldTarget = target(initial);

  const pending = mutations.saveBody(oldTarget, "D1");
  assert.equal(cache.get("一.md")?.body, "D1");
  const external = note({ title: "外部标题", body: "外部 V2", mtime: 333 });
  cache.replace(external);
  gate.resolve({ ok: true, data: note({ body: "D1", mtime: 222 }) });
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.code : 0, 2004);
  assert.deepEqual(cache.confirmed({ id: "n1", path: "一.md" }), external);
  assert.equal(cache.get("一.md")?.body, "外部 V2");
  assert.equal(cache.get("一.md")?.mtime, 333);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.disk?.body, "外部 V2");
});

test("UpdateMeta 在等待回包期间外部只改标题/标签推进缓存：不覆盖新版本、不推进目标版本", async () => {
  const initial = note({ title: "旧标题", tags: ["旧"], body: "V1", mtime: 111 });
  const { cache } = await loadedCache([initial]);
  const gate = deferred<Outcome<Note>>();
  const conflicts: { target: NoteTarget; disk: Note | null }[] = [];
  const mutations = createMutations(
    cache,
    requests({ updateMeta: () => gate.promise }),
    () => 1,
    { onConflict: (given, disk) => conflicts.push({ target: given, disk }) },
  );
  const oldTarget = target(initial);

  const pending = mutations.updateMeta(oldTarget, { tags: ["本地"] });
  const external = note({ title: "外部标题", tags: ["外部"], body: "V1", mtime: 333 });
  cache.replace(external);
  gate.resolve({
    ok: true,
    data: note({
      title: "旧标题",
      path: "一.md",
      tags: ["本地"],
      body: "V1",
      mtime: 222,
    }),
  });
  const outcome = await pending;

  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.code : 0, 2004);
  assert.deepEqual(cache.confirmed({ id: "n1", path: "一.md" }), external);
  assert.equal(cache.get("一.md")?.title, "外部标题");
  assert.equal(cache.get("一.md")?.mtime, 333);
  assert.deepEqual(mutations.resolveTarget(oldTarget), oldTarget);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0]?.disk?.title, "外部标题");
});

test("UpdateMeta 排队期间才出现确认冲突时，也拦截不发请求", async () => {
  const initial = note({ mtime: 111 });
  const { cache } = await loadedCache([initial]);
  const saveGate = deferred<Outcome<Note>>();
  let conflict = false;
  let metaCalls = 0;
  const mutations = createMutations(
    cache,
    requests({
      save: () => saveGate.promise,
      updateMeta: async () => {
        metaCalls += 1;
        return { ok: true, data: note({ mtime: 333 }) };
      },
    }),
    () => 1,
    { hasConflict: () => conflict },
  );
  const oldTarget = target(initial);
  const saving = mutations.saveBody(oldTarget, "新正文");
  const meta = mutations.updateMeta(oldTarget, { tags: ["x"] });
  conflict = true;
  saveGate.resolve({ ok: true, data: note({ body: "新正文", mtime: 222 }) });
  await saving;
  await settle();

  const outcome = await meta;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.code : 0, 2004);
  assert.equal(metaCalls, 0);
  assert.equal(cache.confirmed({ id: "n1", path: "一.md" })?.mtime, 222);
});
