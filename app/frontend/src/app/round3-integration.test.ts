import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageDraft } from "md-blockkit";
import type { MetaInput, NoteRefInput, SaveInput } from "../generated/mygo.ts";
import { createCache } from "../api/cache.ts";
import { createEvents } from "../api/events.ts";
import type { EventSource } from "../api/events.ts";
import { createMutations } from "../api/mutation.ts";
import type { MutationRequests } from "../api/mutation.ts";
import { removeNote } from "./actions/index.ts";
import { migrateTargetPath, startExternalChanges } from "./events.ts";
import { coverDataOf, reloadDiskNote } from "./session.ts";
import { createAutosaveStore } from "../features/autosave/store.ts";
import type { AutosaveStore, Timers } from "../features/autosave/store.ts";
import { createEditorStore } from "../features/editor/store.ts";
import { createFormStore } from "../features/form/store.ts";
import { createImageStore } from "../features/image/store.ts";
import { bodyReferencesImage } from "../features/image/url.ts";
import { createWorkspaceStore } from "../features/workspace/store.ts";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteKey, targetOfNote } from "../shared/target.ts";
import type { Note } from "../shared/types.ts";

class FakeTimers implements Timers {
  private seq = 0;
  private now = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  after(fn: () => void, ms: number): unknown {
    this.seq += 1;
    this.tasks.set(this.seq, { at: this.now + ms, fn });
    return this.seq;
  }

  cancel(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= this.now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) {
        break;
      }
      this.tasks.delete(due[0]);
      due[1].fn();
      await settle();
    }
    await settle();
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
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

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    title: "四月",
    path: "四月.md",
    tags: [],
    body: "V1",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

interface Fixture {
  disk: Map<string, Note>;
  cache: ReturnType<typeof createCache>;
  editor: ReturnType<typeof createEditorStore>;
  image: ReturnType<typeof createImageStore>;
  workspace: ReturnType<typeof createWorkspaceStore>;
  mutations: ReturnType<typeof createMutations>;
  autosave: AutosaveStore;
  timers: FakeTimers;
  saves: SaveInput[];
  metas: MetaInput[];
  removes: NoteRefInput[];
  creates: MetaInput[];
  setSave: (fn: (input: SaveInput) => Outcome<Note> | Promise<Outcome<Note>>) => void;
  setUpdateMeta: (
    fn: (input: MetaInput) => Outcome<Note> | Promise<Outcome<Note>>,
  ) => void;
  setRemove: (fn: (input: NoteRefInput) => Outcome<unknown> | Promise<Outcome<unknown>>) => void;
  remember: () => void;
  refreshCache: () => Promise<void>;
}

function backendSave(disk: Map<string, Note>, input: SaveInput): Outcome<Note> {
  const current = disk.get(input.path);
  if (current === undefined || current.id !== input.id) {
    return { ok: false, code: 1001, message: messageOf(1001) };
  }
  if (current.mtime !== input.baseMtime) {
    return { ok: false, code: 2004, message: messageOf(2004) };
  }
  const next = {
    ...current,
    body: input.body,
    mtime: current.mtime + 111,
    updated: "2026-12-02T09:00:00Z",
  };
  disk.set(next.path, next);
  return { ok: true, data: next };
}

function backendUpdateMeta(disk: Map<string, Note>, input: MetaInput): Outcome<Note> {
  const current = disk.get(input.path);
  if (current === undefined || current.id !== input.id) {
    return { ok: false, code: 1001, message: messageOf(1001) };
  }
  if (current.mtime !== input.baseMtime) {
    return { ok: false, code: 2004, message: messageOf(2004) };
  }
  let next = {
    ...current,
    mtime: current.mtime + 111,
    updated: "2026-12-02T09:00:00Z",
    ...(input.tags === undefined ? {} : { tags: [...input.tags] }),
  };
  if (input.title !== undefined && input.title !== current.title) {
    const newPath = `${input.title}.md`;
    if (newPath !== input.path && disk.has(newPath)) {
      return { ok: false, code: 2002, message: "名字被占了" };
    }
    disk.delete(input.path);
    next = { ...next, title: input.title, path: newPath };
  }
  disk.set(next.path, next);
  return { ok: true, data: next };
}

function fixture(initial: Note[]): Fixture {
  const disk = new Map<string, Note>(initial.map((item) => [item.path, { ...item }]));
  const saves: SaveInput[] = [];
  const metas: MetaInput[] = [];
  const removes: NoteRefInput[] = [];
  const creates: MetaInput[] = [];
  let saveImpl = (input: SaveInput) => backendSave(disk, input);
  let metaImpl = (input: MetaInput) => backendUpdateMeta(disk, input);
  let removeImpl = (input: NoteRefInput): Outcome<unknown> => {
    const current = disk.get(input.path);
    if (current === undefined || current.id !== input.id) {
      return { ok: false, code: 1001, message: messageOf(1001) };
    }
    if (current.mtime !== input.baseMtime) {
      return { ok: false, code: 2004, message: messageOf(2004) };
    }
    disk.delete(input.path);
    return { ok: true, data: null };
  };
  const createImpl = (input: MetaInput): Outcome<Note> => {
    const id = `new${creates.length}`;
    const title = input.title ?? "新";
    let path = `${title}.md`;
    let index = 2;
    while (disk.has(path)) {
      path = `${title} (${index}).md`;
      index += 1;
    }
    const created = note({
      id,
      title,
      path,
      tags: input.tags === undefined ? [] : [...input.tags],
      body: input.body ?? "",
      mtime: 500 + creates.length,
    });
    disk.set(path, created);
    return { ok: true, data: created };
  };
  const gen = 1;
  const cache = createCache(
    async () => ({ ok: true, data: { gen, notes: [...disk.values()].map((n) => ({ ...n })) } }),
    () => gen,
  );
  const requests: MutationRequests = {
    save: async (input) => {
      saves.push({ ...input });
      return saveImpl(input);
    },
    updateMeta: async (input) => {
      metas.push({ ...input });
      return metaImpl(input);
    },
    create: async (input) => {
      creates.push({ ...input });
      return createImpl(input);
    },
    duplicate: async () => ({ ok: false, code: 0, message: messageOf(undefined) }),
    remove: async (input) => {
      removes.push({ ...input });
      return removeImpl(input);
    },
  };
  let autosaveRef: AutosaveStore | null = null;
  const mutations = createMutations(cache, requests, () => gen, {
    hasConflict: (target) => autosaveRef?.hasConflict(noteKey(target)) ?? false,
    onMetaConflict: (target, latest) => autosaveRef?.reportConflict(target, 2004, latest),
  });
  const editor = createEditorStore(cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/upload.png" }),
    readBlob: async () => "QUJD",
    resolveTarget: (target) => mutations.resolveTarget(target),
    targetValid: (target) => {
      const resolved = mutations.resolveTarget(target);
      return (
        resolved.id !== "" &&
        resolved.path !== "" &&
        Number.isFinite(resolved.baseMtime) &&
        resolved.baseMtime > 0 &&
        cache.confirmed({ id: resolved.id, path: resolved.path }) !== undefined
      );
    },
    previewReferenced: (url) => editor.usesImage(url),
  });
  const workspace = createWorkspaceStore();
  const timers = new FakeTimers();
  const autosave = createAutosaveStore({
    save: (target, body) => mutations.saveBody(target, body),
    draftOf: (key) => {
      const ref = parseRef(key);
      return ref === null ? null : image.toDisk(editor.bodyOf(ref));
    },
    blockedFailureOf: (key) => {
      const ref = parseRef(key);
      return ref === null ? null : image.blockedFailure(editor.bodyOf(ref));
    },
    savedOf: (key) => {
      const ref = parseRef(key);
      return ref === null ? undefined : cache.confirmed(ref)?.body;
    },
    titleOf: (key) => {
      const ref = parseRef(key);
      return ref === null ? "这篇笔记" : (cache.confirmed(ref)?.title ?? "这篇笔记");
    },
    createCopy: async (key, body) => {
      const ref = parseRef(key);
      const current = ref === null ? undefined : (cache.confirmed(ref) ?? cache.getTarget(ref));
      if (current === undefined) {
        return { ok: false, code: 1001, message: messageOf(1001) };
      }
      const cover = await coverDataOf(current.cover ?? "", image.coverUrl);
      if (!cover.ok) {
        return { ok: false, code: cover.code, message: cover.message };
      }
      return mutations.create({
        title: current.title,
        tags: [...current.tags],
        ...(cover.data === null ? {} : { cover: { data: cover.data } }),
        body,
      });
    },
    reloadDisk: (key) => {
      const ref = parseRef(key);
      if (ref === null) {
        return Promise.resolve({ ok: false, code: 0, message: messageOf(undefined) });
      }
      return reloadDiskNote(cache, ref);
    },
    migrateSavedAs: (previous, created) => {
      const prevRef = { id: previous.id, path: previous.path };
      const nextRef = { id: created.id, path: created.path };
      image.retarget(prevRef, targetOfNote(created));
      workspace.rename(prevRef, nextRef);
      editor.rename(prevRef, nextRef);
      workspace.open(nextRef);
      if (!editor.hasDraft(nextRef)) {
        editor.setBody(nextRef, image.toDisplay(created.body));
      }
    },
    applyReloaded: (previous, latest) => {
      const prevRef = { id: previous.id, path: previous.path };
      const nextRef = { id: latest.id, path: latest.path };
      if (prevRef.id !== nextRef.id || prevRef.path !== nextRef.path) {
        workspace.rename(prevRef, nextRef);
        editor.rename(prevRef, nextRef);
      }
      editor.setBody(nextRef, image.toDisplay(latest.body));
    },
    applyDiscarded: (previous, latest) => {
      const prevRef = { id: previous.id, path: previous.path };
      image.cancelTarget(prevRef);
      mutations.invalidateTargets(previous.id);
      if (latest === null) {
        cache.remove(prevRef.path, prevRef.id);
        editor.forget(prevRef);
        workspace.close(noteKey(prevRef));
        return;
      }
      const nextRef = { id: latest.id, path: latest.path };
      if (nextRef.id !== prevRef.id || nextRef.path !== prevRef.path) {
        image.cancelTarget(nextRef);
      }
      cache.add(latest);
      if (nextRef.id !== prevRef.id || nextRef.path !== prevRef.path) {
        cache.remove(prevRef.path, prevRef.id);
        workspace.rename(prevRef, nextRef);
        editor.rename(prevRef, nextRef);
      }
      editor.forget(nextRef);
      editor.setBody(nextRef, image.toDisplay(latest.body));
    },
    timers,
  });
  autosaveRef = autosave;
  return {
    disk,
    cache,
    editor,
    image,
    workspace,
    mutations,
    autosave,
    timers,
    saves,
    metas,
    removes,
    creates,
    setSave(fn) {
      saveImpl = fn as typeof saveImpl;
    },
    setUpdateMeta(fn) {
      metaImpl = fn as typeof metaImpl;
    },
    setRemove(fn) {
      removeImpl = fn as typeof removeImpl;
    },
    remember() {},
    async refreshCache() {
      await cache.load();
    },
  };
}

function parseRef(key: string): { id: string; path: string } | null {
  const cut = key.indexOf("|");
  if (cut <= 0) {
    return null;
  }
  const path = key.slice(0, cut);
  const id = key.slice(cut + 1);
  return path === "" || id === "" ? null : { id, path };
}

test("#1 场景②：有草稿时合法改标题/标签响应推进目标版本与新路径，D 随后正常保存不冲突", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "dirty");

  const form = createFormStore(
    f.mutations.create,
    f.mutations.updateMeta,
    undefined,
    f.mutations.resolveTarget,
  );
  form.open(f.cache.confirmed(ref)!, targetOfNote(f.cache.confirmed(ref)!));
  form.setTitle("改名");
  form.addTag();
  form.setTagDraft("新标签");
  form.addTag();
  const result = await form.submit();
  assert.notEqual(result, null);
  assert.equal(f.metas.length, 1);
  assert.equal("body" in (f.metas[0] as object), false);
  migrateTargetPath(result!.previousTarget!, targetOfNote(result!.note), {
    workspace: f.workspace,
    editor: f.editor,
    autosave: f.autosave,
  });

  const renamed = { id: "n1", path: "改名.md" };
  assert.equal(f.cache.get("四月.md"), undefined);
  assert.deepEqual(f.cache.confirmed(renamed)?.tags, ["新标签"]);
  assert.equal(f.cache.confirmed(renamed)?.body, "V1");
  assert.equal(f.autosave.hasConflict(noteKey(renamed)), false);
  assert.equal(f.autosave.phaseOf(noteKey(renamed)), "dirty");

  await f.timers.advance(1500);
  assert.equal(f.saves.length, 1);
  assert.deepEqual(
    { path: f.saves[0]?.path, baseMtime: f.saves[0]?.baseMtime, body: f.saves[0]?.body },
    { path: "改名.md", baseMtime: 222, body: "本地草稿 D" },
  );
  assert.equal(f.autosave.phaseOf(noteKey(renamed)), "saved");
  assert.equal(f.cache.confirmed(renamed)?.body, "本地草稿 D");
  assert.equal(f.disk.get("改名.md")?.body, "本地草稿 D");
  assert.deepEqual(f.disk.get("改名.md")?.tags, ["新标签"]);
});

test("#1 场景①：元数据响应带外部正文 V2 时拒绝推进，保留草稿与磁盘结果并进入 #6", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(target);
  f.disk.set("四月.md", note({ body: "外部 V2", mtime: 222 }));

  // 模拟响应成功但正文已是外部 V2（不能把新版号拿来推进草稿基线）。
  f.setUpdateMeta(async () => ({
    ok: true,
    data: note({ title: "四月", path: "四月.md", tags: ["新标签"], body: "外部 V2", mtime: 222 }),
  }));
  const outcome = await f.mutations.updateMeta(target, { tags: ["新标签"] });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.ok === false ? outcome.code : 0, 2004);

  assert.equal(f.autosave.hasConflict(noteKey(ref)), true);
  const failure = f.autosave.failure();
  assert.equal(failure?.kind, "external");
  assert.equal(failure?.code, 2004);
  assert.equal(failure?.disk?.body, "外部 V2");
  assert.equal(f.cache.confirmed(ref)?.body, "V1");
  assert.equal(f.cache.confirmed(ref)?.mtime, 111);
  assert.equal(f.editor.bodyOf(ref), "本地草稿 D");

  await f.timers.advance(60_000);
  assert.equal(f.saves.length, 0, "冲突后自动/手动保存都不用旧基线覆盖 V2");
  assert.equal(await f.autosave.flush(), false);
  assert.equal(f.saves.length, 0);
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "failed");
  assert.equal(f.editor.bodyOf(ref), "本地草稿 D");
  assert.equal(f.disk.get("四月.md")?.body, "外部 V2", "外部 V2 正文保留");
});

test("#1 场景④：已发生 2004 后再改元数据，冲突不解除且不允许用旧基线覆盖", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(target);
  f.disk.set("四月.md", note({ body: "外部 V2", mtime: 222 }));
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");
  const saveCalls = f.saves.length;

  // 再改元数据：即便响应成功且正文等于旧确认基线，也不能解除冲突或推进版本。
  f.setUpdateMeta(async () => ({
    ok: true,
    data: note({ path: "四月.md", body: "V1", mtime: 333 }),
  }));
  const meta = await f.mutations.updateMeta(target, { tags: ["新标签"] });
  assert.equal(meta.ok, false);
  assert.equal(meta.ok === false ? meta.code : 0, 2004);
  assert.equal(f.autosave.hasConflict(noteKey(ref)), true);
  assert.equal(f.cache.confirmed(ref)?.mtime, 111);
  assert.equal(f.mutations.resolveTarget(target).baseMtime, 111);

  // 手动重试/flush 都不会把旧基线发出去覆盖外部 V2。
  f.autosave.saveNow(noteKey(ref));
  f.autosave.retry(noteKey(ref));
  assert.equal(await f.autosave.flush(), false);
  await settle();
  assert.equal(f.saves.length, saveCalls);
  assert.equal(f.disk.get("四月.md")?.body, "外部 V2");
  assert.equal(f.autosave.failure()?.kind, "external");

  // 明确重载后冲突解除，读取最新磁盘版本。
  assert.equal(await f.autosave.reload(), true);
  assert.equal(f.autosave.hasConflict(noteKey(ref)), false);
  assert.equal(f.cache.confirmed(ref)?.body, "外部 V2");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saved");
});

test("#1 场景③：提交 D1 后继续输入 D2，D1 成功只确认 D1，D2 仍脏并随后保存", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  let count = 0;
  f.setSave((input) => {
    count += 1;
    if (count === 1) {
      return gate;
    }
    return backendSave(f.disk, input);
  });

  f.editor.setBody(ref, "D1");
  f.autosave.touch(target);
  await f.timers.advance(1500);
  assert.equal(f.cache.get(ref.path)?.body, "D1", "发出后界面先看乐观正文");
  assert.equal(f.cache.confirmed(ref)?.body, "V1");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saving");

  f.editor.setBody(ref, "D2");
  f.autosave.touch(target);
  const savedD1 = backendSave(f.disk, {
    id: "n1",
    path: "四月.md",
    body: "D1",
    baseMtime: 111,
    gen: 1,
  });
  release(savedD1);
  await settle();

  assert.equal(f.cache.confirmed(ref)?.body, "D1");
  assert.equal(f.cache.confirmed(ref)?.mtime, 222);
  assert.equal(f.editor.bodyOf(ref), "D2", "后续输入不被 D1 成功回退");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "dirty");

  await f.timers.advance(1500);
  assert.equal(f.saves.length, 2);
  assert.equal(f.saves[1]?.body, "D2");
  assert.equal(f.saves[1]?.baseMtime, 222);
  assert.equal(f.cache.confirmed(ref)?.body, "D2");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saved");
  assert.equal(f.disk.get("四月.md")?.body, "D2", "重开读到 D2");
});

test("#1 在途失败只撤本次乐观副本，不回退新编辑也不推进基线", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  let count = 0;
  f.setSave((input) => {
    count += 1;
    if (count === 1) {
      return gate;
    }
    return backendSave(f.disk, input);
  });
  f.editor.setBody(ref, "D1");
  f.autosave.touch(target);
  await f.timers.advance(1500);
  f.editor.setBody(ref, "D2");
  f.autosave.touch(target);
  release({ ok: false, code: 2002, message: "写不进去" });
  await settle();

  assert.equal(f.cache.get(ref.path)?.body, "V1", "失败只撤本次乐观副本");
  assert.equal(f.cache.confirmed(ref)?.body, "V1");
  assert.equal(f.cache.confirmed(ref)?.mtime, 111);
  assert.equal(f.editor.bodyOf(ref), "D2");
  assert.notEqual(f.autosave.phaseOf(noteKey(ref)), "saved");

  await f.timers.advance(1500);
  assert.equal(f.saves.at(-1)?.body, "D2");
  assert.equal(f.saves.at(-1)?.baseMtime, 111, "基线没有被失败或新编辑推进");
  assert.equal(f.cache.confirmed(ref)?.body, "D2");
});

test("#1 图片比较用 toDisk 映射后的磁盘正文：显示协议地址不误判脏/冲突，保存不写 blob", async () => {
  const initial = note({ body: "![图](media/2026/a.png)" });
  const f = fixture([initial]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };

  f.editor.setBody(ref, "![图](http://media.localhost/media/2026/a.png)");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saved", "显示地址映射回相对正文后与基线一致");

  f.editor.setBody(ref, "![图](http://media.localhost/media/2026/a.png) 改");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  await f.timers.advance(1500);
  assert.equal(f.saves.at(-1)?.body, "![图](media/2026/a.png) 改");
  assert.equal(f.cache.confirmed(ref)?.body, "![图](media/2026/a.png) 改");
  assert.equal(f.autosave.hasConflict(noteKey(ref)), false);

  // 元数据响应正文仍是相对路径，与确认基线一致，不应误报冲突。
  const meta = await f.mutations.updateMeta(targetOfNote(f.cache.confirmed(ref)!), {
    tags: ["图"],
  });
  assert.equal(meta.ok, true);
  assert.equal(f.autosave.hasConflict(noteKey(ref)), false);
});

test("#4 输入后立即删除：删除前保存最新草稿，删除请求使用新版本，回收后清理关联状态", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "最新正文");
  f.autosave.touch(target);
  f.workspace.open(ref);
  const failures: string[] = [];
  let left = 0;

  await removeNote(target, {
    api: { remove: f.mutations.remove, resolveTarget: f.mutations.resolveTarget },
    autosave: f.autosave,
    editor: f.editor,
    workspace: f.workspace,
    leaveEditor: () => {
      left += 1;
    },
    prepareBody: () => {},
    reportFailure: (title) => failures.push(title),
  });

  assert.deepEqual(failures, []);
  assert.equal(f.saves.length, 1);
  assert.equal(f.saves[0]?.body, "最新正文");
  assert.equal(f.saves[0]?.baseMtime, 111);
  assert.equal(f.removes.length, 1);
  assert.equal(f.removes[0]?.baseMtime, 222);
  assert.equal(f.disk.has("四月.md"), false);
  assert.equal(f.cache.get("四月.md"), undefined);
  assert.deepEqual(f.workspace.get().tabs, []);
  assert.equal(f.editor.hasDraft(ref), false);
  assert.equal(left, 1);
});

test("#4 保存成功但回收失败：保留最新已保存笔记并允许重新删除，不提前 forget", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "最新正文");
  f.autosave.touch(target);
  f.workspace.open(ref);
  let removeCalls = 0;
  f.setRemove((input) => {
    removeCalls += 1;
    if (removeCalls === 1) {
      return { ok: false, code: 5002, message: messageOf(5002) };
    }
    const current = f.disk.get(input.path);
    if (current === undefined || current.id !== input.id) {
      return { ok: false, code: 1001, message: messageOf(1001) };
    }
    if (current.mtime !== input.baseMtime) {
      return { ok: false, code: 2004, message: messageOf(2004) };
    }
    f.disk.delete(input.path);
    return { ok: true, data: null };
  });
  const failures: { title: string; code: number }[] = [];
  const deps = {
    api: { remove: f.mutations.remove, resolveTarget: f.mutations.resolveTarget },
    autosave: f.autosave,
    editor: f.editor,
    workspace: f.workspace,
    leaveEditor: () => {},
    prepareBody: () => {},
    reportFailure: (title: string, failure: { code: number }) =>
      failures.push({ title, code: failure.code }),
  };

  await removeNote(target, deps);

  assert.deepEqual(failures, [{ title: "没能删掉这一页", code: 5002 }]);
  assert.equal(f.cache.confirmed(ref)?.body, "最新正文", "最新保存的内容保留");
  assert.equal(f.cache.confirmed(ref)?.mtime, 222);
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saved");
  assert.equal(f.editor.hasDraft(ref), true);
  assert.equal(f.workspace.get().tabs.length, 1);
  assert.equal(f.removes.length, 1);

  // 重新删除：不再要求保存，使用已保存版本成功回收。
  await removeNote(target, deps);
  assert.equal(failures.length, 1, "第二次删除不再失败");
  assert.equal(f.removes.length, 2);
  assert.equal(f.removes[1]?.baseMtime, 222);
  assert.equal(f.cache.get("四月.md"), undefined);
  assert.deepEqual(f.workspace.get().tabs, []);
  assert.equal(f.editor.hasDraft(ref), false);
});

test("#4 无关 B 笔记保存失败不阻塞已保存的 A 删除", async () => {
  const a = note({ id: "a", title: "A", path: "A.md", body: "旧A" });
  const b = note({ id: "b", title: "B", path: "B.md", body: "旧B" });
  const f = fixture([a, b]);
  await f.cache.load();
  f.setSave((input) =>
    input.path === "B.md"
      ? { ok: false, code: 2002, message: "B 写不进去" }
      : backendSave(f.disk, input),
  );
  const refA = { id: "a", path: "A.md" };
  const refB = { id: "b", path: "B.md" };
  f.editor.setBody(refB, "新B");
  f.autosave.touch(targetOfNote(f.cache.confirmed(refB)!));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await f.timers.advance(wait);
  }
  assert.equal(f.autosave.phaseOf(noteKey(refB)), "failed");
  const failuresBefore = f.saves.length;

  f.editor.setBody(refA, "新A");
  f.autosave.touch(targetOfNote(f.cache.confirmed(refA)!));
  f.workspace.open(refA);
  const reported: string[] = [];
  await removeNote(targetOfNote(f.cache.confirmed(refA)!), {
    api: { remove: f.mutations.remove, resolveTarget: f.mutations.resolveTarget },
    autosave: f.autosave,
    editor: f.editor,
    workspace: f.workspace,
    leaveEditor: () => {},
    prepareBody: () => {},
    reportFailure: (title) => reported.push(title),
  });

  assert.deepEqual(reported, []);
  assert.equal(f.saves.length, failuresBefore + 1);
  assert.equal(f.saves.at(-1)?.body, "新A");
  assert.equal(f.removes.length, 1);
  assert.equal(f.removes[0]?.path, "A.md");
  assert.equal(f.cache.get("A.md"), undefined);
  assert.equal(f.cache.confirmed(refB)?.body, "旧B");
  assert.equal(f.autosave.phaseOf(noteKey(refB)), "failed");
  assert.equal(f.autosave.listFailures().length, 1);
  assert.equal(f.autosave.listFailures()[0]?.key, noteKey(refB));
});

test("#6 外改冲突另存新笔记：新笔记正文/标签/原文件不变，原冲突迁到新 ID/路径", async () => {
  const initial = note({ tags: ["旧标签"], body: "V1" });
  const f = fixture([initial]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(target);
  // 外部写 V2，保存得到 2004。
  const external = { ...initial, body: "外部 V2", mtime: 222 };
  f.disk.set("四月.md", external);
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");

  assert.equal(await f.autosave.saveAs(), true);
  assert.equal(f.creates.length, 1);
  assert.equal(f.creates[0]?.body, "本地草稿 D", "另存提交本地草稿而非磁盘 V2");
  assert.deepEqual(f.creates[0]?.tags, ["旧标签"]);
  assert.equal(f.creates[0]?.title, "四月");
  assert.equal(f.disk.get("四月.md")?.body, "外部 V2", "原文件不被修改");
  const created = [...f.cache.all()].find((n) => n.id.startsWith("new"));
  assert.notEqual(created, undefined);
  assert.equal(created?.path, "四月 (2).md");
  assert.equal(f.autosave.hasConflict(noteKey(ref)), false);
  assert.equal(f.autosave.hasConflict(noteKey({ id: created!.id, path: created!.path })), false);
  assert.equal(f.autosave.phaseOf(noteKey({ id: created!.id, path: created!.path })), "saved");
  assert.equal(f.cache.get(created!.path)?.body, "本地草稿 D");
});

test("#6 外改冲突另存带图片：另存提交 toDisk 相对路径正文，重开新笔记图片地址可显示", async () => {
  const initial = note({ body: "V1" });
  const f = fixture([initial]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  const display = "![图](http://media.localhost/media/2026/a.png) 本地";
  f.editor.setBody(ref, display);
  f.autosave.touch(target);
  f.disk.set("四月.md", note({ body: "外部 V2", mtime: 222 }));
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");

  assert.equal(await f.autosave.saveAs(), true);
  assert.equal(f.creates[0]?.body, "![图](media/2026/a.png) 本地");
  const created = [...f.cache.all()].find((n) => n.id.startsWith("new"));
  assert.notEqual(created, undefined);
  assert.equal(created?.body, "![图](media/2026/a.png) 本地");
  const newRef = { id: created!.id, path: created!.path };
  assert.equal(f.editor.bodyOf(newRef), display);
  assert.equal(f.autosave.phaseOf(noteKey(newRef)), "saved");
  // 重开新笔记时按显示格式转换，图片协议地址可用。
  assert.equal(
    f.image.toDisplay(f.cache.confirmed(newRef)!.body),
    display,
  );
  assert.equal(f.disk.get("四月.md")?.body, "外部 V2", "原文件不被修改");
});

test("#6 外删冲突另存：另存成功后登记新 ID/路径；原路径保持消失", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "可抢救草稿");
  f.autosave.touch(target);
  f.disk.delete("四月.md");
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.saves.length, 1);
  assert.equal(f.disk.has("四月.md"), false, "外删后不会自动重建原文件");

  assert.equal(await f.autosave.saveAs(), true);
  const created = [...f.cache.all()].find((n) => n.id.startsWith("new"));
  assert.notEqual(created, undefined);
  assert.equal(created?.body, "可抢救草稿");
  assert.equal(f.autosave.hasConflict(noteKey(ref)), false);
  assert.equal(
    f.autosave.phaseOf(noteKey({ id: created!.id, path: created!.path })),
    "saved",
  );
});

test("#6 重载最新磁盘版本：丢弃本地草稿并更新缓存/编辑器，读取磁盘又有变化的最新正文", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(target);
  f.disk.set("四月.md", { ...f.cache.confirmed(ref)!, body: "外部 V2", mtime: 222 });
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");

  // 用户确认重载前磁盘又变为 V3：读取最新可信版本。
  f.disk.set("四月.md", { ...f.cache.confirmed(ref)!, body: "磁盘 V3", mtime: 333 });
  assert.equal(await f.autosave.reload(), true);
  assert.equal(f.autosave.failure(), null);
  assert.equal(f.cache.confirmed(ref)?.body, "磁盘 V3");
  assert.equal(f.editor.bodyOf(ref), "磁盘 V3");
  assert.equal(f.autosave.phaseOf(noteKey(ref)), "saved");
  assert.equal(f.disk.get("四月.md")?.body, "磁盘 V3");
});

test("#2 重载只接受请求路径：同 id 的 b.md 不会被接收为 a.md 的草稿/页签迁移", async () => {
  const a = note({ id: "same", path: "a.md", title: "A", body: "a旧", mtime: 111 });
  const b = note({ id: "same", path: "b.md", title: "B", body: "b旧", mtime: 111 });
  const f = fixture([a, b]);
  await f.cache.load();
  const refA = { id: "same", path: "a.md" };
  const refB = { id: "same", path: "b.md" };
  const targetA = targetOfNote(f.cache.confirmed(refA)!);
  f.workspace.open(refA);
  f.editor.setBody(refA, "A 本地草稿");
  f.autosave.reportConflict(targetA, 2004, null);
  f.disk.delete("a.md");

  assert.equal(await f.autosave.reload(noteKey(refA)), false);

  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.autosave.failure()?.code, 1001);
  assert.equal(f.autosave.hasConflict(noteKey(refA)), true);
  assert.equal(f.editor.bodyOf(refA), "A 本地草稿");
  assert.equal(f.cache.confirmed(refB)?.body, "b旧");
  assert.deepEqual(f.workspace.get().tabs, [refA]);
  assert.equal(f.autosave.phaseOf(noteKey(refB)), "saved");
});

test("#5 明确放弃外部冲突：重载最新磁盘更新副本/编辑器，后续保存用新版本", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const key = noteKey(ref);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  f.disk.set("四月.md", note({ body: "外部 V2", mtime: 222 }));
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");

  f.disk.set("四月.md", note({ body: "磁盘 V3", mtime: 333 }));
  assert.equal(await f.autosave.discard(key), true);

  assert.equal(f.autosave.hasConflict(key), false);
  assert.equal(f.autosave.failure(), null);
  assert.equal(f.cache.confirmed(ref)?.body, "磁盘 V3");
  assert.equal(f.cache.confirmed(ref)?.mtime, 333);
  assert.equal(f.editor.bodyOf(ref), "磁盘 V3");
  assert.equal(f.autosave.phaseOf(key), "saved");

  f.editor.setBody(ref, "磁盘 V3 改");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  await f.timers.advance(1500);
  assert.equal(f.saves.at(-1)?.body, "磁盘 V3 改");
  assert.equal(f.saves.at(-1)?.baseMtime, 333);
  assert.equal(f.autosave.phaseOf(key), "saved");
});

test("#5 放弃时文件已不存在：清掉缓存行/草稿/页签，不回填旧正文", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const key = noteKey(ref);
  f.workspace.open(ref);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  f.disk.delete("四月.md");
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.cache.get("四月.md")?.body, "V1");

  assert.equal(await f.autosave.discard(key), true);

  assert.equal(f.cache.get("四月.md"), undefined);
  assert.deepEqual(f.workspace.get().tabs, []);
  assert.equal(f.editor.hasDraft(ref), false);
  assert.equal(f.editor.bodyOf(ref), "");
  assert.equal(f.autosave.failure(), null);
  assert.equal(f.autosave.hasConflict(key), false);
  assert.equal(f.autosave.phaseOf(key), "saved");
});

test("#6 另存时原封面读取失败：不创建无封面新笔记，保留冲突与草稿并显示 actionError", async () => {
  const initial = note({ cover: "covers/四月.png" });
  const f = fixture([initial]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const key = noteKey(ref);
  f.editor.setBody(ref, "本地草稿 D");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  f.disk.set("四月.md", note({ body: "外部 V2", mtime: 222 }));
  await f.timers.advance(1500);
  assert.equal(f.autosave.failure()?.kind, "external");

  const originalFetch = globalThis.fetch;
  let fetchCalls = 0;
  try {
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      return { ok: false } as Response;
    }) as unknown as typeof fetch;
    assert.equal(await f.autosave.saveAs(), false);
    assert.equal(fetchCalls, 1);
    assert.equal(f.creates.length, 0);
    assert.equal(f.autosave.hasConflict(key), true);
    assert.equal(f.autosave.failure()?.kind, "external");
    assert.equal(f.autosave.failure()?.pendingAction, null);
    assert.notEqual(f.autosave.failure()?.actionError, null);
    assert.equal(f.editor.bodyOf(ref), "本地草稿 D");
    assert.equal(f.disk.get("四月.md")?.body, "外部 V2");

    const bytes = Uint8Array.from([65, 66, 67]);
    globalThis.fetch = (async (url: string | URL | Request) => {
      assert.equal(String(url), f.image.coverUrl("covers/四月.png"));
      return { ok: true, arrayBuffer: async () => bytes.buffer as ArrayBuffer } as Response;
    }) as unknown as typeof fetch;
    assert.equal(await f.autosave.saveAs(), true);
    assert.equal(f.creates.length, 1);
    assert.deepEqual(f.creates[0]?.cover, { data: "QUJD" });
    assert.equal(f.creates[0]?.body, "本地草稿 D");
    assert.equal(f.autosave.hasConflict(key), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("#7 删除请求在途时继续编辑：回收成功后保留新草稿并转入缺失冲突，不清页签/草稿", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const key = noteKey(ref);
  f.workspace.open(ref);
  f.editor.setBody(ref, "删除前正文");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));

  let releaseRemove: (() => void) | null = null;
  f.setRemove(
    (input) =>
      new Promise<Outcome<unknown>>((resolve) => {
        releaseRemove = () => {
          f.disk.delete(input.path);
          resolve({ ok: true, data: null });
        };
      }),
  );
  let left = 0;
  const failures: { title: string; code: number }[] = [];
  const removing = removeNote(targetOfNote(f.cache.confirmed(ref)!), {
    api: {
      remove: f.mutations.remove,
      resolveTarget: f.mutations.resolveTarget,
      cache: f.cache,
    },
    autosave: f.autosave,
    editor: f.editor,
    workspace: f.workspace,
    leaveEditor: () => {
      left += 1;
    },
    prepareBody: () => {},
    reportFailure: (title, failure) => failures.push({ title, code: failure.code }),
  });
  for (let i = 0; i < 20 && f.removes.length === 0; i += 1) {
    await settle();
  }
  assert.equal(f.removes.length, 1);
  assert.notEqual(releaseRemove, null);

  f.editor.setBody(ref, "删除中又写");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));
  releaseRemove!();
  await removing;

  assert.deepEqual(failures, []);
  assert.equal(left, 0);
  assert.equal(f.disk.has("四月.md"), false);
  assert.equal(f.autosave.hasConflict(key), true);
  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.autosave.failure()?.code, 1001);
  assert.equal(f.editor.bodyOf(ref), "删除中又写");
  assert.deepEqual(f.workspace.get().tabs, [ref]);
  assert.notEqual(f.cache.getTarget(ref), undefined);

  // 新草稿仍可通过另存救回为新笔记。
  assert.equal(await f.autosave.saveAs(), true);
  assert.equal(f.creates.at(-1)?.body, "删除中又写");
});

test("#6 外部移除保留已完成图片草稿：仍按缺失冲突另存提交相对路径正文", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const target = targetOfNote(f.cache.confirmed(ref)!);
  const item = createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
  assert.equal(await f.image.upload(target, item), "done");
  const display = `![图](${item.previewUrl}) 本地`;
  f.editor.setBody(ref, display);
  f.autosave.touch(target);
  f.disk.delete("四月.md");

  const source = fakeSource();
  const events = createEvents(f.cache, source, () => 1);
  const off = startExternalChanges({
    events,
    autosave: f.autosave,
    editor: f.editor,
    image: f.image,
    workspace: f.workspace,
    leaveEditor: () => {},
    prepareBody: () => {},
  });
  source.emit({ kind: "removed", gen: 1, id: "n1", path: "四月.md" });
  assert.equal(f.cache.get("四月.md")?.id, "n1");
  await f.timers.advance(1500);

  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.autosave.failure()?.code, 1001);
  assert.equal(f.editor.bodyOf(ref), display);
  assert.equal(f.image.toDisk(display), "![图](media/2026/upload.png) 本地");
  assert.equal(f.image.blockedReason(display), null);

  assert.equal(await f.autosave.saveAs(), true);
  assert.equal(f.creates.at(-1)?.body, "![图](media/2026/upload.png) 本地");
  const created = [...f.cache.all()].find((item) => item.id.startsWith("new"));
  assert.notEqual(created, undefined);
  assert.equal(created?.body, "![图](media/2026/upload.png) 本地");
  const newRef = { id: created!.id, path: created!.path };
  assert.equal(f.editor.bodyOf(newRef), display);
  assert.equal(f.autosave.phaseOf(noteKey(newRef)), "saved");
  off();
});

test("#7 删除请求在途时写入含已完成图片的新草稿：回收成功仍保留草稿并另存相对路径", async () => {
  const f = fixture([note()]);
  await f.cache.load();
  const ref = { id: "n1", path: "四月.md" };
  const key = noteKey(ref);
  f.workspace.open(ref);
  f.editor.setBody(ref, "删除前正文");
  f.autosave.touch(targetOfNote(f.cache.confirmed(ref)!));

  let releaseRemove: (() => void) | null = null;
  f.setRemove(
    (input) =>
      new Promise<Outcome<unknown>>((resolve) => {
        releaseRemove = () => {
          f.disk.delete(input.path);
          resolve({ ok: true, data: null });
        };
      }),
  );
  let left = 0;
  const failures: string[] = [];
  const removing = removeNote(targetOfNote(f.cache.confirmed(ref)!), {
    api: {
      remove: f.mutations.remove,
      resolveTarget: f.mutations.resolveTarget,
      cache: f.cache,
    },
    autosave: f.autosave,
    editor: f.editor,
    image: f.image,
    workspace: f.workspace,
    leaveEditor: () => {
      left += 1;
    },
    prepareBody: () => {},
    reportFailure: (title) => {
      failures.push(title);
    },
  });
  for (let i = 0; i < 20 && f.removes.length === 0; i += 1) {
    await settle();
  }
  assert.equal(f.removes.length, 1);
  assert.notEqual(releaseRemove, null);

  const currentTarget = targetOfNote(f.cache.confirmed(ref)!);
  const item = createImageDraft(new File(["image"], "b.png", { type: "image/png" }));
  assert.equal(await f.image.upload(currentTarget, item), "done");
  const display = `![图](${item.previewUrl}) 删除中又写`;
  f.editor.setBody(ref, display);
  f.autosave.touch(currentTarget);
  releaseRemove!();
  await removing;

  assert.deepEqual(failures, []);
  assert.equal(left, 0);
  assert.equal(f.disk.has("四月.md"), false);
  assert.equal(f.autosave.hasConflict(key), true);
  assert.equal(f.autosave.failure()?.kind, "missing");
  assert.equal(f.autosave.failure()?.code, 1001);
  assert.equal(f.editor.bodyOf(ref), display);
  assert.equal(f.image.toDisk(display), "![图](media/2026/upload.png) 删除中又写");
  assert.deepEqual(f.workspace.get().tabs, [ref]);
  assert.notEqual(f.cache.getTarget(ref), undefined);

  assert.equal(await f.autosave.saveAs(), true);
  assert.equal(f.creates.at(-1)?.body, "![图](media/2026/upload.png) 删除中又写");
});
