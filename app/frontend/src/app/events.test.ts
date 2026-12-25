import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImageDraft } from "md-blockkit";
import { createCache } from "../api/cache.ts";
import { createEvents } from "../api/events.ts";
import type { EventSource } from "../api/events.ts";
import { startExternalChanges } from "./events.ts";
import { createAutosaveStore } from "../features/autosave/store.ts";
import { createEditorStore } from "../features/editor/store.ts";
import { createImageStore } from "../features/image/store.ts";
import { bodyReferencesImage } from "../features/image/url.ts";
import { createLibraryStore } from "../features/library/store.ts";
import { createWorkspaceStore } from "../features/workspace/store.ts";
import { noteKey } from "../shared/target.ts";
import type { Outcome } from "../shared/call.ts";
import type { Note, NoteRef, NoteTarget } from "../shared/types.ts";

function note(overrides: Partial<Note> = {}): Note {
  return {
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    mtime: 111,
    ...overrides,
  };
}

function ref(value: Note = note()): NoteRef {
  return { path: value.path };
}

function imageDraft(previewUrl: string): ImageDraft {
  const blob = new Blob(["image"], { type: "image/png" });
  return {
    id: previewUrl,
    originalFile: new File([blob], "a.png", { type: "image/png" }),
    uploadBlob: blob,
    previewUrl,
    type: "static",
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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

async function harness(
  initial: Note[],
  gen = 1,
  source = fakeSource(),
  saveImage: (target: NoteTarget, data: string) => Promise<Outcome<string>> = async () => ({
    ok: true,
    data: "media/2026/x.png",
  }),
  readBlob: (blob: Blob) => Promise<string> = async () => "QUJD",
) {
  const cache = createCache(
    async () => ({ ok: true, data: { gen, notes: initial } }),
    () => gen,
  );
  await cache.load();
  const editor = createEditorStore(cache, bodyReferencesImage);
  const workspace = createWorkspaceStore();
  const image = createImageStore({
    saveImage,
    readBlob,
    previewReferenced: (url) => editor.usesImage(url),
  });
  const autosave = createAutosaveStore({
    save: async (target, body) => {
      const current = cache.getTarget(target);
      if (current === undefined) {
        return { ok: false, code: 1001, message: "不在了" };
      }
      return { ok: true, data: { ...current, body, mtime: current.mtime + 1 } };
    },
    draftOf: (key) => image.toDisk(editor.bodyOf({ path: key })),
    blockedReasonOf: (key) => image.blockedReason(editor.bodyOf({ path: key })),
    savedOf: (key) => cache.getTarget({ path: key })?.body,
    titleOf: (key) => cache.getTarget({ path: key })?.title ?? "这篇笔记",
  });
  const events = createEvents(cache, source, () => gen);
  let left = 0;
  const prepared: string[] = [];
  const order: string[] = [];
  workspace.subscribe(() => {
    order.push(`workspace:${workspace.get().active?.path ?? ""}`);
  });
  const off = startExternalChanges({
    events,
    autosave,
    editor,
    image,
    workspace,
    leaveEditor: () => {
      left += 1;
      order.push(`leave:${workspace.get().active?.path ?? ""}`);
    },
    prepareBody: (target) => {
      prepared.push(noteKey(target));
      order.push(`prepare:${noteKey(target)}`);
    },
  });
  function open(value: Note = note()): void {
    const r = ref(value);
    workspace.open(r);
    const current = cache.getTarget(r);
    if (current !== undefined) {
      editor.setBody(r, image.toDisplay(current.body));
    }
  }
  function tabs(): string[] {
    return workspace.get().tabs.map((item) => item.path);
  }
  function active(): string | null {
    const state = workspace.get().active;
    return state === null ? null : state.path;
  }
  return {
    cache,
    editor,
    workspace,
    autosave,
    image,
    source,
    off,
    open,
    tabs,
    active,
    prepared,
    order,
    left: () => left,
  };
}

test("外部改动同步到打开的编辑器与自动保存基线，不改页签", async () => {
  const h = await harness([note(), note({ title: "二", path: "二.md" })]);
  h.open(note());
  h.open(note({ title: "二", path: "二.md" }));
  assert.equal(h.active(), "二.md");

  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: note({ body: "外部新正文", mtime: 222 }) });

  assert.equal(h.cache.get("一.md")?.body, "外部新正文");
  assert.equal(h.editor.bodyOf(ref()), "外部新正文");
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "saved");
  assert.equal(h.active(), "二.md");
  assert.equal(h.left(), 0);
});

test("有草稿时正文不同的外部改动不盖草稿，也不换副本的 mtime", async () => {
  const h = await harness([note()]);
  h.open(note());
  h.editor.setBody(ref(), "我的草稿");
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "dirty");

  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: note({ body: "外部又改", mtime: 999 }) });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("一.md")?.mtime, 111);
  assert.equal(h.editor.bodyOf(ref()), "我的草稿");
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "dirty");
});

test("有草稿时外部改名以旧路径 removed + 新路径 added 到达：旧路径保留草稿与页签，新路径加入副本", async () => {
  const h = await harness([note()]);
  h.open(note());
  h.editor.setBody(ref(), "我的草稿");
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "dirty");

  const renamed = note({ title: "改名", path: "改名.md", mtime: 333 });
  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });
  h.source.emit({ kind: "added", gen: 1, path: "改名.md", note: renamed });

  const nextRef = ref(renamed);
  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.equal(h.cache.get("改名.md"), renamed);
  assert.deepEqual(h.tabs(), ["一.md"]);
  assert.equal(h.active(), "一.md");
  assert.equal(h.editor.bodyOf(ref()), "我的草稿");
  assert.equal(h.editor.hasDraft(ref()), true);
  assert.equal(h.editor.hasDraft(nextRef), false);
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "dirty");
});

test("外部删除有草稿的 a 后再新增 d：d 进入缓存与目录，a 的草稿保留且不迁到 d", async () => {
  const a = note({ path: "a.md", title: "A", body: "a旧" });
  const d = note({ path: "d.md", title: "D", body: "d新", mtime: 333 });
  const h = await harness([a]);
  const library = createLibraryStore(h.cache);
  await library.load();
  h.open(a);
  h.editor.setBody(ref(a), "a草稿");

  h.source.emit({ kind: "removed", gen: 1, path: "a.md" });
  h.source.emit({ kind: "added", gen: 1, path: "d.md", note: d });

  assert.deepEqual(h.cache.get("d.md"), d);
  assert.equal(h.cache.get("a.md")?.body, "a旧");
  assert.deepEqual(h.tabs(), ["a.md"]);
  assert.equal(h.editor.bodyOf(ref(a)), "a草稿");
  assert.equal(h.editor.hasDraft(ref(a)), true);
  assert.equal(h.editor.hasDraft(ref(d)), false);
  assert.equal(h.autosave.phaseOf(noteKey(ref(a))), "dirty");
  assert.equal(h.autosave.phaseOf(noteKey(ref(d))), "saved");
  const view = library.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    assert.deepEqual(
      view.rows.map((row) => row.path).sort(),
      ["a.md", "d.md"],
    );
  }
});

test("外部新增放进副本，不碰打开着的页签", async () => {
  const h = await harness([note()]);
  h.open(note());

  h.source.emit({
    kind: "added",
    gen: 1,
    path: "三.md",
    note: note({ title: "三", path: "三.md", body: "新来的", mtime: 300 }),
  });

  assert.equal(h.cache.get("三.md")?.body, "新来的");
  assert.deepEqual(h.tabs(), ["一.md"]);
  assert.equal(h.autosave.phaseOf(noteKey(note({ path: "三.md" }))), "saved");
  assert.equal(h.left(), 0);
});

test("外部删除只关对应路径的页签与草稿，另一路径不受影响，当前页换到相邻页", async () => {
  const first = note({ path: "a.md", title: "A" });
  const second = note({ path: "b.md", title: "B" });
  const h = await harness([first, second]);
  h.open(first);
  h.open(second);
  h.editor.setBody(ref(first), "a草稿");
  const mark = h.order.length;

  h.source.emit({ kind: "removed", gen: 1, path: "b.md" });

  assert.equal(h.cache.get("b.md"), undefined);
  assert.equal(h.cache.get("a.md")?.path, "a.md");
  assert.deepEqual(h.tabs(), ["a.md"]);
  assert.equal(h.active(), "a.md");
  assert.equal(h.editor.hasDraft(ref(first)), true);
  assert.equal(h.editor.bodyOf(ref(first)), "a草稿");
  assert.equal(h.editor.hasDraft(ref(second)), false);
  assert.deepEqual(h.prepared, [noteKey(ref(first))]);
  assert.equal(h.left(), 1);
  // 必须在切到相邻页之前离开编辑器，否则正文失焦时拿不到新页的 value。
  assert.deepEqual(h.order.slice(mark), ["leave:b.md", "workspace:a.md", "prepare:a.md"]);
});

test("有草稿的路径被外部删除：页签、副本与草稿都保住", async () => {
  const h = await harness([note()]);
  h.open(note());
  h.editor.setBody(ref(), "我的草稿");

  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.deepEqual(h.tabs(), ["一.md"]);
  assert.equal(h.editor.bodyOf(ref()), "我的草稿");
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "dirty");
  assert.equal(h.left(), 0);
});

test("同路径外部正文更新有草稿：保留页签、副本与旧草稿，不覆盖编辑器", async () => {
  const oldNote = note({ path: "一.md", body: "旧正文" });
  const newNote = note({ path: "一.md", body: "新正文", mtime: 222 });
  const h = await harness([oldNote]);
  h.open(oldNote);
  h.editor.setBody(ref(oldNote), "我的草稿");

  h.source.emit({ kind: "updated", gen: 1, path: "一.md", note: newNote });

  assert.equal(h.cache.get("一.md")?.body, "旧正文");
  assert.deepEqual(h.tabs(), ["一.md"]);
  assert.equal(h.editor.bodyOf(ref(oldNote)), "我的草稿");
  assert.equal(h.editor.hasDraft(ref(oldNote)), true);
  assert.equal(h.autosave.phaseOf(noteKey(ref(oldNote))), "dirty");
});

test("旧代际事件不会改动页签、草稿、目录副本与自动保存基线", async () => {
  const h = await harness([note({ body: "B正文" })], 2);
  h.open(note({ body: "B正文" }));

  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "一.md",
    note: note({ body: "A旧事件", mtime: 999 }),
  });
  h.source.emit({
    kind: "added",
    gen: 1,
    path: "新.md",
    note: note({ path: "新.md", body: "A新增" }),
  });
  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });

  assert.equal(h.cache.get("一.md")?.body, "B正文");
  assert.equal(h.cache.get("新.md"), undefined);
  assert.equal(h.editor.bodyOf(ref()), "B正文");
  assert.deepEqual(h.tabs(), ["一.md"]);
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "saved");
});

test("A 延迟广播与旧快照在切到 B 后释放：B 的正文、目录与自动保存基线都不变；B 第一条真实事件正常应用", async () => {
  // A 会话（gen=1）先订阅并打开同路径笔记；A 的广播迟迟未到。
  const sharedSource = fakeSource();
  const a = await harness([note({ body: "A正文" })], 1, sharedSource);
  a.open(note({ body: "A正文" }));

  // 切到 B 会话（gen=2，同路径不同正文）：旧 A 订阅已被替换，仅保留延迟广播要释放的旧载荷。
  const bSource = fakeSource();
  const b = await harness([note({ body: "B正文", mtime: 222 })], 2, bSource);
  b.open(note({ body: "B正文", mtime: 222 }));
  const library = createLibraryStore(b.cache);
  await library.load();
  const baselineBefore = b.autosave.phaseOf(noteKey(ref()));

  // 把 A 的延迟 added/updated/removed（gen=1）释放到新会话的订阅与旧会话上。
  for (const payload of [
    { kind: "added", gen: 1, path: "新.md", note: note({ path: "新.md", body: "A新增" }) },
    { kind: "updated", gen: 1, path: "一.md", note: note({ body: "A旧更新", mtime: 999 }) },
    { kind: "removed", gen: 1, path: "一.md" },
  ]) {
    bSource.emit(payload);
    sharedSource.emit(payload);
  }

  assert.equal(b.cache.get("一.md")?.body, "B正文");
  assert.equal(b.cache.get("一.md")?.mtime, 222);
  assert.equal(b.editor.bodyOf(ref()), "B正文");
  assert.equal(b.autosave.phaseOf(noteKey(ref())), baselineBefore);
  const view = library.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    assert.deepEqual(view.rows.map((row) => row.path), ["一.md"]);
    assert.equal(view.rows[0]?.excerpt, "B正文");
  }

  // 新库第一条真实事件（gen=2）正常应用。
  const fresh = note({ body: "B更新", mtime: 333 });
  bSource.emit({ kind: "updated", gen: 2, path: "一.md", note: fresh });
  assert.equal(b.cache.get("一.md")?.body, "B更新");
  assert.equal(b.editor.bodyOf(ref()), "B更新");
  assert.equal(b.autosave.phaseOf(noteKey(ref())), "saved");
});

test("外部 removed 取消该笔记在途图片任务：迟到回包不结算，清理可重复调用", async () => {
  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await harness([note()], 1, fakeSource(), () => {
    started();
    return gate.promise;
  });
  const item = imageDraft("blob:http://localhost/ext-removed");
  const pending = h.image.upload({ path: "一.md", baseMtime: 111 }, item);
  await waiting;

  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });
  assert.equal(h.cache.get("一.md"), undefined);
  assert.equal(h.autosave.phaseOf(noteKey(ref())), "saved");

  gate.resolve({ ok: true, data: "media/2026/late.png" });
  assert.equal(await pending, "ignored");
  assert.equal(h.image.toDisk(`![图](${item.previewUrl})`), null);

  h.image.cancelTarget(ref());
  h.image.cancelTarget(ref());
  h.image.markEditorReleased(item.previewUrl);
  assert.equal(h.image.drafts().size, 0);
  h.image.markEditorReleased(item.previewUrl);
  assert.equal(h.image.drafts().size, 0);
});

test("外部 removed 遇到保留草稿时也取消目标任务，草稿与迟到回包都不受影响", async () => {
  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await harness([note()], 1, fakeSource(), () => {
    started();
    return gate.promise;
  });
  h.open(note());
  h.editor.setBody(ref(), "我的草稿");
  const item = imageDraft("blob:http://localhost/draft-kept");
  const pending = h.image.upload({ path: "一.md", baseMtime: 111 }, item);
  await waiting;

  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });
  assert.equal(h.editor.bodyOf(ref()), "我的草稿");
  assert.equal(h.cache.get("一.md")?.body, "旧正文");

  gate.resolve({ ok: true, data: "media/2026/late.png" });
  assert.equal(await pending, "ignored");
  assert.equal(h.image.toDisk(`![图](${item.previewUrl})`), null);
  h.image.markEditorReleased(item.previewUrl);
  assert.equal(h.image.drafts().size, 0);
});

test("外部 removed 保留已完成图片映射：未保存草稿仍可落相对路径，不被当成没存好", async () => {
  const h = await harness([note()]);
  const item = imageDraft("blob:http://localhost/done-kept");
  const target: NoteTarget = { path: "一.md", baseMtime: 111 };
  assert.equal(await h.image.upload(target, item), "done");
  h.open(note());
  const body = `![图](${item.previewUrl}) 草稿`;
  h.editor.setBody(ref(), body);

  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });

  assert.equal(h.editor.bodyOf(ref()), body);
  assert.equal(h.image.toDisk(body), "![图](media/2026/x.png) 草稿");
  assert.equal(h.image.blockedReason(body), null);
  h.image.cancelTarget(ref());
  assert.equal(h.image.toDisk(body), "![图](media/2026/x.png) 草稿");
});

test("外部元数据 draftKept 推进图片目标：SaveImage 首回包 2004 后用新版本重试成功", async () => {
  const firstGate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const calls: NoteTarget[] = [];
  let count = 0;
  const h = await harness([note()], 1, fakeSource(), (target) => {
    calls.push(target);
    count += 1;
    if (count === 1) {
      started();
      return firstGate.promise;
    }
    return Promise.resolve({ ok: true, data: "media/2026/new.png" });
  });
  h.open(note());
  h.editor.setBody(ref(), "本地改");
  const item = imageDraft("blob:http://localhost/draft-kept-meta");
  const target: NoteTarget = { path: "一.md", baseMtime: 111 };
  const body = `![图](${item.previewUrl}) 草稿`;
  h.editor.setBody(ref(), body);
  const pending = h.image.upload(target, item);
  await waiting;

  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "一.md",
    note: note({ title: "改名", body: "旧正文", mtime: 333 }),
  });
  firstGate.resolve({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" });

  assert.equal(await pending, "done");
  assert.deepEqual(calls, [
    { path: "一.md", baseMtime: 111 },
    { path: "一.md", baseMtime: 333 },
  ]);
  assert.equal(h.image.toDisk(body), "![图](media/2026/new.png) 草稿");
  assert.equal(h.image.blockedReason(body), null);
});

test("外部元数据 draftKept 发生在读图期间：SaveImage 直接用新版本", async () => {
  const readGate = deferred<string>();
  let readStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const calls: NoteTarget[] = [];
  const h = await harness(
    [note()],
    1,
    fakeSource(),
    async (target) => {
      calls.push({ ...target });
      return { ok: true, data: "media/2026/new.png" };
    },
    () => {
      readStarted();
      return readGate.promise;
    },
  );
  h.open(note());
  const item = imageDraft("blob:http://localhost/read-meta");
  h.editor.setBody(ref(), `![图](${item.previewUrl})`);
  const pending = h.image.upload({ path: "一.md", baseMtime: 111 }, item);
  await waiting;
  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "一.md",
    note: note({ path: "一.md", tags: ["新"], body: "旧正文", mtime: 333 }),
  });
  readGate.resolve("QUJD");

  assert.equal(await pending, "done");
  assert.deepEqual(calls, [{ path: "一.md", baseMtime: 333 }]);
  const body = `![图](${item.previewUrl})`;
  assert.equal(h.image.toDisk(body), "![图](media/2026/new.png)");
  assert.equal(h.editor.bodyOf({ path: "一.md" }), body);
});

test("有草稿时外部改名以 removed + added 到达：取消旧路径在途图片任务，新路径不自动接收", async () => {
  const readGate = deferred<string>();
  let readStarted!: () => void;
  const waiting = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const calls: NoteTarget[] = [];
  const h = await harness(
    [note()],
    1,
    fakeSource(),
    async (target) => {
      calls.push({ ...target });
      return { ok: true, data: "media/2026/new.png" };
    },
    () => {
      readStarted();
      return readGate.promise;
    },
  );
  h.open(note());
  const item = imageDraft("blob:http://localhost/read-rename");
  const body = `![图](${item.previewUrl})`;
  h.editor.setBody(ref(), body);
  const pending = h.image.upload({ path: "一.md", baseMtime: 111 }, item);
  await waiting;
  const renamed = note({ title: "改名", path: "改名.md", body: "旧正文", mtime: 333 });
  h.source.emit({ kind: "removed", gen: 1, path: "一.md" });
  h.source.emit({ kind: "added", gen: 1, path: "改名.md", note: renamed });
  readGate.resolve("QUJD");

  assert.equal(await pending, "ignored");
  assert.deepEqual(calls, []);
  assert.equal(h.image.toDisk(body), null);
  assert.equal(h.editor.bodyOf(ref()), body);
});

test("同路径外部 updated 不按身份换手取消在途图片任务，迟到成功仍落在原路径", async () => {
  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const h = await harness([note({ path: "一.md" })], 1, fakeSource(), () => {
    started();
    return gate.promise;
  });
  const item = imageDraft("blob:http://localhost/same-path");
  const pending = h.image.upload({ path: "一.md", baseMtime: 111 }, item);
  await waiting;

  h.source.emit({
    kind: "updated",
    gen: 1,
    path: "一.md",
    note: note({ path: "一.md", body: "外部更新", mtime: 222 }),
  });
  gate.resolve({ ok: true, data: "media/2026/late.png" });
  assert.equal(await pending, "done");
  assert.equal(h.image.toDisk(`![图](${item.previewUrl})`), "![图](media/2026/late.png)");
  assert.equal(h.editor.bodyOf({ path: "一.md" }), "外部更新");
});
