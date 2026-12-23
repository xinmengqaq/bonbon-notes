import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageDraft } from "md-blockkit";
import type { ImageInput, MetaInput, NoteRefInput, SaveInput } from "../generated/mygo.ts";
import { createCache } from "../api/cache.ts";
import { removeNote } from "./actions/index.ts";
import {
  FLUSH_FAILED_MESSAGE,
  changeWorkspace,
  coverDataOf,
  createSession,
  reloadDiskNote,
  unbindWorkspace,
} from "./session.ts";
import type { Session, SwitchableSession, WorkspaceSwitchDeps } from "./session.ts";
import { createImageStore } from "../features/image/store.ts";
import type { Outcome } from "../shared/call.ts";
import { noteKey, targetOfNote } from "../shared/target.ts";
import type { Note, NoteTarget, RootInfo } from "../shared/types.ts";

type CallWith = (method: string, args: unknown[], options?: unknown) => unknown;

function installMygo(callWith: CallWith): () => void {
  const host = globalThis as { mygo?: unknown };
  const previous = host.mygo;
  host.mygo = { callWith };
  return () => {
    host.mygo = previous;
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function installFakeFileReader(): () => void {
  const host = globalThis as { FileReader?: unknown };
  const previous = host.FileReader;
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: ((error?: unknown) => void) | null = null;
    error: Error | null = null;
    readAsDataURL(blob: Blob): void {
      void blob.text().then((text) => {
        this.result = `data:image/png;base64,${btoa(text)}`;
        this.onload?.();
      });
    }
  }
  host.FileReader = FakeFileReader;
  return () => {
    host.FileReader = previous;
  };
}

interface HarnessOptions {
  flush?: () => Promise<boolean>;
  failureMessage?: string;
  pickRoot?: () => Promise<Outcome<RootInfo | null>>;
  unbindRoot?: () => Promise<Outcome<unknown>>;
  refreshPending?: () => Promise<void>;
}

function harness(options: HarnessOptions = {}) {
  const calls: string[] = [];
  const current: SwitchableSession = {
    api: {
      pickRoot: async () => {
        calls.push("pickRoot");
        return options.pickRoot === undefined
          ? { ok: true, data: { path: "/库", gen: 7, recovered: true } }
          : options.pickRoot();
      },
      unbindRoot: async () => {
        calls.push("unbindRoot");
        return options.unbindRoot === undefined ? { ok: true, data: null } : options.unbindRoot();
      },
      dispose: () => calls.push("api.dispose"),
    },
    autosave: {
      flush: async () => {
        calls.push("flush");
        return options.flush === undefined ? true : options.flush();
      },
      failure: () => {
        calls.push("failure");
        return options.failureMessage === undefined
          ? null
          : {
              key: "k",
              id: "n1",
              path: "一.md",
              title: "一",
              message: options.failureMessage,
              code: 2002,
              kind: "io" as const,
              disk: null,
              acknowledged: false,
              pendingAction: null,
              actionError: null,
            };
      },
      dispose: () => calls.push("autosave.dispose"),
    },
    image: { dispose: () => calls.push("image.dispose") },
  };
  let replaced: Session | null = null;
  const deps: WorkspaceSwitchDeps = {
    current,
    boot: {
      setRoot: (root, gen, recovered) =>
        calls.push(`setRoot:${root}:${gen}:${recovered}`),
      clearRoot: () => calls.push("clearRoot"),
      refreshPending: async () => {
        calls.push("refreshPending");
        if (options.refreshPending !== undefined) {
          await options.refreshPending();
        }
      },
    },
    newSession: (gen) => {
      calls.push(`newSession:${gen}`);
      return createSession(gen);
    },
    replaceSession: (next) => {
      calls.push("replaceSession");
      replaced = next;
    },
  };
  return { deps, calls, replaced: () => replaced };
}

test("换库前 flush 失败返回失败原因，不 dispose、不换会话、不选夹", async () => {
  const h = harness({
    flush: async () => false,
    failureMessage: "图片还没存好",
  });

  assert.deepEqual(await changeWorkspace(h.deps), {
    status: "failed",
    code: 2002,
    message: "图片还没存好",
  });
  assert.deepEqual(h.calls, ["flush", "failure"]);
  assert.equal(h.replaced(), null);
});

test("flush 抛错按未保存处理，没有失败详情时用固定提示", async () => {
  const h = harness({
    flush: async () => {
      throw new Error("桥断了");
    },
  });

  assert.deepEqual(await changeWorkspace(h.deps), {
    status: "failed",
    code: 0,
    message: FLUSH_FAILED_MESSAGE,
  });
  assert.deepEqual(h.calls, ["flush", "failure"]);
  assert.equal(h.replaced(), null);
});

test("打开已登记项目复用 flush 与代际替换，目标失败保留旧会话", async () => {
  const h = harness();
  const failed = await changeWorkspace(h.deps, async () => ({
    ok: false,
    code: 4006,
    message: "项目信息已变化",
  }));
  assert.deepEqual(failed, { status: "failed", code: 4006, message: "项目信息已变化" });
  assert.deepEqual(h.calls, ["flush", "refreshPending"]);
  assert.equal(h.replaced(), null);

  const ok = harness();
  const done = await changeWorkspace(ok.deps, async () => ({
    ok: true,
    data: { path: "D:/Notes/B", gen: 9 },
  }));
  assert.deepEqual(done, { status: "done" });
  assert.deepEqual(ok.calls, [
    "flush",
    "api.dispose",
    "autosave.dispose",
    "image.dispose",
    "newSession:9",
    "replaceSession",
    "setRoot:D:/Notes/B:9:false",
    "refreshPending",
  ]);
  assert.equal(ok.replaced()?.api.gen(), 9);
});

test("换库选夹失败保留旧会话并刷新待恢复，取消返回 cancelled 且不 dispose/不建新会话", async () => {
  const failed = harness({
    pickRoot: async () => ({ ok: false, code: 4003, message: "这个文件夹不能写入" }),
  });
  assert.deepEqual(await changeWorkspace(failed.deps), {
    status: "failed",
    code: 4003,
    message: "这个文件夹不能写入",
  });
  assert.deepEqual(failed.calls, ["flush", "pickRoot", "refreshPending"]);
  assert.equal(failed.replaced(), null);

  const cancelled = harness({
    pickRoot: async () => ({ ok: true, data: null }),
  });
  assert.deepEqual(await changeWorkspace(cancelled.deps), { status: "cancelled" });
  assert.deepEqual(cancelled.calls, ["flush", "pickRoot"]);
  assert.equal(cancelled.replaced(), null);
});

test("换库选夹失败等待恢复刷新完成后再返回原失败结果", async () => {
  let refreshStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    refreshStarted = resolve;
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({
    pickRoot: async () => ({ ok: false, code: 4003, message: "这个文件夹不能写入" }),
    refreshPending: () => {
      refreshStarted();
      return gate;
    },
  });
  let settled = false;
  const running = changeWorkspace(h.deps).then((result) => {
    settled = true;
    return result;
  });
  await started;
  assert.equal(settled, false);
  release();
  assert.deepEqual(await running, {
    status: "failed",
    code: 4003,
    message: "这个文件夹不能写入",
  });
  assert.deepEqual(h.calls, ["flush", "pickRoot", "refreshPending"]);
});

test("换库成功先 dispose 旧会话再按 PickRoot 的代际建新会话，并同步新库根、代际与恢复信号", async () => {
  const h = harness();

  assert.deepEqual(await changeWorkspace(h.deps), { status: "done" });
  assert.deepEqual(h.calls, [
    "flush",
    "pickRoot",
    "api.dispose",
    "autosave.dispose",
    "image.dispose",
    "newSession:7",
    "replaceSession",
    "setRoot:/库:7:true",
    "refreshPending",
  ]);
  assert.notEqual(h.replaced(), null);
  assert.equal(h.replaced()?.api.gen(), 7);
});

test("换库成功后待恢复刷新异常不把已完成的换库改成失败", async () => {
  const h = harness({
    refreshPending: async () => {
      throw new Error("桥断了");
    },
  });

  assert.deepEqual(await changeWorkspace(h.deps), { status: "done" });
  assert.deepEqual(h.calls, [
    "flush",
    "pickRoot",
    "api.dispose",
    "autosave.dispose",
    "image.dispose",
    "newSession:7",
    "replaceSession",
    "setRoot:/库:7:true",
    "refreshPending",
  ]);
});

test("A→B→A 重新启用同路径仍使用新代际，旧会话只在成功后释放", async () => {
  let gen = 1;
  let path = "D:\\A";
  const h = harness({
    pickRoot: async () => ({ ok: true, data: { path, gen: gen++ } }),
  });

  await changeWorkspace(h.deps);
  path = "D:\\B";
  await changeWorkspace(h.deps);
  path = "D:\\A";
  await changeWorkspace(h.deps);

  assert.deepEqual(
    h.calls.filter((call) => call.startsWith("newSession:")),
    ["newSession:1", "newSession:2", "newSession:3"],
  );
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith("setRoot:")),
    ["setRoot:D:\\A:1:false", "setRoot:D:\\B:2:false", "setRoot:D:\\A:3:false"],
  );
});

test("解绑前 flush 或 unbindRoot 失败都保留旧会话", async () => {
  const flushFailed = harness({
    flush: async () => false,
    failureMessage: "还有内容没保存好",
  });
  assert.deepEqual(await unbindWorkspace(flushFailed.deps), {
    status: "failed",
    code: 2002,
    message: "还有内容没保存好",
  });
  assert.deepEqual(flushFailed.calls, ["flush", "failure"]);
  assert.equal(flushFailed.replaced(), null);

  const unbindFailed = harness({
    unbindRoot: async () => ({ ok: false, code: 2003, message: "没法解除绑定" }),
  });
  assert.deepEqual(await unbindWorkspace(unbindFailed.deps), {
    status: "failed",
    code: 2003,
    message: "没法解除绑定",
  });
  assert.deepEqual(unbindFailed.calls, ["flush", "unbindRoot"]);
  assert.equal(unbindFailed.replaced(), null);
});

test("解绑成功先 dispose 旧会话再建无活动库代际的新会话，并回到首启选夹页", async () => {
  const h = harness();

  assert.deepEqual(await unbindWorkspace(h.deps), { status: "done" });
  assert.deepEqual(h.calls, [
    "flush",
    "unbindRoot",
    "api.dispose",
    "autosave.dispose",
    "image.dispose",
    "newSession:0",
    "replaceSession",
    "clearRoot",
    "refreshPending",
  ]);
  assert.equal(h.replaced()?.api.gen(), 0);
});


test("reloadDiskNote 只接受请求路径的条目：同 id 别的路径返回 null，不跨路径迁移", async () => {
  const b = {
    id: "same",
    title: "B",
    path: "b.md",
    tags: [],
    body: "b",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  const cache = createCache(
    async () => ({ ok: true, data: { gen: 1, notes: [b] } }),
    () => 1,
  );
  await cache.load();

  assert.deepEqual(await reloadDiskNote(cache, { id: "same", path: "a.md" }), {
    ok: true,
    data: null,
  });
  const exact = await reloadDiskNote(cache, { id: "same", path: "b.md" });
  assert.equal(exact.ok && exact.data?.path, "b.md");

  const failing = createCache(
    async () => ({ ok: false, code: 2003, message: "读不到" }),
    () => 1,
  );
  assert.deepEqual(await reloadDiskNote(failing, { id: "same", path: "a.md" }), {
    ok: false,
    code: 2003,
    message: "读不到",
  });
});

test("coverDataOf 区分无封面与读取失败：有封面读不到必须失败，不能静默创建无封面新笔记", async () => {
  let fetches = 0;
  const noCover = await coverDataOf("", (cover) => cover, async () => {
    fetches += 1;
    return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) };
  });
  assert.deepEqual(noCover, { ok: true, data: null });
  assert.equal(fetches, 0);

  const readFailed = await coverDataOf("covers/a.png", (cover) => `media://${cover}`, async () => ({
    ok: false,
    arrayBuffer: async () => new ArrayBuffer(0),
  }));
  assert.equal(readFailed.ok, false);
  assert.equal(readFailed.ok === false ? readFailed.code : 0, 3003);

  const unsupported = await coverDataOf("covers/a.png", (cover) => cover, null);
  assert.equal(unsupported.ok, false);

  const bytes = Uint8Array.from([65, 66, 67]);
  const loaded = await coverDataOf(
    "covers/a.png",
    (cover) => `media://${cover}`,
    async (url) => {
      assert.equal(url, "media://covers/a.png");
      return { ok: true, arrayBuffer: async () => bytes.buffer as ArrayBuffer };
    },
  );
  assert.deepEqual(loaded, { ok: true, data: "QUJD" });

  const dataUrl = await coverDataOf("data:image/png;base64,QUJD", (cover) => cover, null);
  assert.deepEqual(dataUrl, { ok: true, data: "QUJD" });
});

test("api.saveImage 发送前核对解析后的目标仍是本会话确认副本，并保留目标证据与代际", async () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const existing: Note = {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  const restore = installMygo((method, args) => {
    calls.push({ method, args });
    if (method === "Service.Catalog") {
      return { ok: true, data: { gen: 1, notes: [existing] } };
    }
    if (method === "Service.SaveImage") {
      return { ok: true, data: "media/2026/a.png" };
    }
    return { ok: false, code: 0, message: "unexpected" };
  });
  try {
    const session = createSession(1);
    assert.equal((await session.api.cache.load()).ok, true);
    const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
    const saved = await session.api.saveImage(target, "QUJD");
    assert.equal(saved.ok, true);
    const sent = calls
      .filter((call) => call.method === "Service.SaveImage")
      .map((call) => call.args[0] as ImageInput);
    assert.deepEqual(sent, [{ id: "n1", path: "一.md", baseMtime: 111, gen: 1, data: "QUJD" }]);

    session.api.cache.remove("一.md", "n1");
    const stale = await session.api.saveImage(target, "QUJD");
    assert.equal(stale.ok, false);
    assert.equal(calls.filter((call) => call.method === "Service.SaveImage").length, 1);

    // 同 id 其他路径存在也不能替代已删除的旧目标。
    session.api.cache.add({ ...existing, path: "b.md", mtime: 222 });
    const wrongPath = await session.api.saveImage(target, "QUJD");
    assert.equal(wrongPath.ok, false);
    assert.equal(calls.filter((call) => call.method === "Service.SaveImage").length, 1);
  } finally {
    restore();
  }
});

test("api.saveImage 按本地成功改名解析最新路径与版本后再发送", async () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const existing: Note = {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  const renamed: Note = { ...existing, title: "改名", path: "改名.md", mtime: 333 };
  let notes = [{ ...existing }];
  const restore = installMygo((method, args) => {
    calls.push({ method, args });
    if (method === "Service.Catalog") {
      return { ok: true, data: { gen: 1, notes: notes.map((item) => ({ ...item })) } };
    }
    if (method === "Service.UpdateMeta") {
      notes = [{ ...renamed }];
      return { ok: true, data: { ...renamed } };
    }
    if (method === "Service.SaveImage") {
      return { ok: true, data: "media/2026/a.png" };
    }
    return { ok: false, code: 0, message: "unexpected" };
  });
  try {
    const session = createSession(1);
    assert.equal((await session.api.cache.load()).ok, true);
    const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
    const meta = await session.api.updateMeta(target, { title: "改名" });
    assert.equal(meta.ok, true);

    const saved = await session.api.saveImage(target, "QUJD");
    assert.equal(saved.ok, true);
    const sent = calls
      .filter((call) => call.method === "Service.SaveImage")
      .map((call) => call.args[0] as ImageInput);
    assert.deepEqual(sent, [{ id: "n1", path: "改名.md", baseMtime: 333, gen: 1, data: "QUJD" }]);
  } finally {
    restore();
  }
});

test("api.saveImage 本地确认副本版本与目标证据不符时返回 2004 且不发写入请求", async () => {
  const calls: { method: string; args: unknown[] }[] = [];
  const existing: Note = {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  let notes = [{ ...existing }];
  const restore = installMygo((method, args) => {
    calls.push({ method, args });
    if (method === "Service.Catalog") {
      return { ok: true, data: { gen: 1, notes: notes.map((item) => ({ ...item })) } };
    }
    if (method === "Service.SaveImage") {
      return { ok: true, data: "media/2026/a.png" };
    }
    return { ok: false, code: 0, message: "unexpected" };
  });
  try {
    const session = createSession(1);
    assert.equal((await session.api.cache.load()).ok, true);
    notes = [{ ...existing, body: "外部新正文", mtime: 222 }];
    assert.equal((await session.api.cache.load()).ok, true);

    const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
    const outcome = await session.api.saveImage(target, "QUJD");
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok ? 0 : outcome.code, 2004);
    assert.equal(calls.filter((call) => call.method === "Service.SaveImage").length, 0);
  } finally {
    restore();
  }
});

test("放弃/缺失目标清理取消该笔记图片任务，预览等编辑器释放回调后回收", async () => {
  const hostFR = globalThis as { FileReader?: unknown };
  const previousFR = hostFR.FileReader;
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: ((error?: unknown) => void) | null = null;
    error: Error | null = null;
    readAsDataURL(blob: Blob): void {
      void blob.text().then((text) => {
        this.result = `data:image/png;base64,${btoa(text)}`;
        this.onload?.();
      });
    }
  }
  hostFR.FileReader = FakeFileReader;

  const existing: Note = {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  let listCalls = 0;
  let saveImageStarted!: () => void;
  const waitingSaveImage = new Promise<void>((resolve) => {
    saveImageStarted = resolve;
  });
  const saveGate = deferred<unknown>();
  const restore = installMygo((method) => {
    if (method === "Service.Catalog") {
      listCalls += 1;
      return { ok: true, data: { gen: 1, notes: listCalls === 1 ? [existing] : [] } };
    }
    if (method === "Service.SaveImage") {
      saveImageStarted();
      return saveGate.promise;
    }
    return { ok: false, code: 0, message: "unexpected" };
  });
  try {
    const session = createSession(1);
    assert.equal((await session.api.cache.load()).ok, true);
    const ref = { id: "n1", path: "一.md" };
    const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
    const draft = createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
    session.workspace.open(ref);
    session.editor.setBody(ref, `![图](${draft.previewUrl})`);
    const pending = session.image.upload(target, draft);
    await waitingSaveImage;

    session.autosave.reportConflict(target, 1001, null);
    assert.equal(await session.autosave.discard(noteKey(target)), true);
    assert.equal(session.api.cache.getTarget(ref), undefined);
    assert.equal(session.editor.hasDraft(ref), false);
    assert.equal(session.workspace.get().tabs.length, 0);

    saveGate.resolve({ ok: true, data: "media/2026/late.png" });
    assert.equal(await pending, "ignored");
    assert.equal(session.image.toDisk(`![图](${draft.previewUrl})`), null);
    // 编辑器还没回调释放前预览保留；回调后才回收。
    assert.equal(session.image.drafts().has(draft.previewUrl), true);
    session.image.markEditorReleased(draft.previewUrl);
    assert.equal(session.image.drafts().size, 0);
  } finally {
    restore();
    hostFR.FileReader = previousFR;
  }
});

test("换库 dispose 取消旧会话图片任务，迟到回包不触碰新会话", async () => {
  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const image = createImageStore({
    saveImage: () => {
      started();
      return gate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const draft = createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
  const pending = image.upload({ id: "n1", path: "一.md", baseMtime: 111 }, draft);
  await waiting;

  const current: SwitchableSession = {
    api: {
      pickRoot: async () => ({ ok: true, data: { path: "B", gen: 2 } }),
      unbindRoot: async () => ({ ok: true, data: null }),
      dispose: () => {},
    },
    autosave: { flush: async () => true, failure: () => null, dispose: () => {} },
    image,
  };
  const replaced: Session[] = [];
  const result = await changeWorkspace({
    current,
    boot: { setRoot: () => {}, clearRoot: () => {}, refreshPending: async () => {} },
    newSession: (gen) => createSession(gen),
    replaceSession: (next) => {
      replaced.push(next);
    },
  });

  assert.deepEqual(result, { status: "done" });
  assert.equal(image.isDisposed(), true);
  gate.resolve({ ok: true, data: "media/2026/a.png" });
  assert.equal(await pending, "ignored");
  assert.equal(image.drafts().size, 0);
  const next = replaced[0];
  assert.notEqual(next, undefined);
  assert.equal(next?.image.isDisposed(), false);
  assert.equal(next?.image.drafts().size, 0);
});

test("另存把旧草稿图片归属迁到新笔记：删旧不影响新笔记保存/取消，删新取消新任务并释放预览", async () => {
  const restoreFR = installFakeFileReader();
  const existing: Note = {
    id: "n1",
    title: "四月",
    path: "四月.md",
    tags: [],
    body: "V1",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
  let disk: Note[] = [{ ...existing }];
  const saveImageCalls: ImageInput[] = [];
  const saveBodies: SaveInput[] = [];
  const createCalls: MetaInput[] = [];
  const deleteCalls: NoteRefInput[] = [];
  const movingGate = deferred<Outcome<string>>();
  const newGate = deferred<Outcome<string>>();
  let movingStarted!: () => void;
  const movingWaiting = new Promise<void>((resolve) => {
    movingStarted = resolve;
  });
  let newStarted!: () => void;
  const newWaiting = new Promise<void>((resolve) => {
    newStarted = resolve;
  });
  let saveImageCount = 0;
  const restore = installMygo((method, args) => {
    if (method === "Service.Catalog") {
      return { ok: true, data: { gen: 1, notes: disk.map((item) => ({ ...item })) } };
    }
    if (method === "Service.SaveImage") {
      saveImageCalls.push({ ...(args[0] as ImageInput) });
      saveImageCount += 1;
      if (saveImageCount === 1) {
        return { ok: true, data: "media/2026/a.png" };
      }
      if (saveImageCount === 2) {
        movingStarted();
        return movingGate.promise;
      }
      if (saveImageCount === 3) {
        newStarted();
        return newGate.promise;
      }
      return { ok: false, code: 0, message: "unexpected" };
    }
    if (method === "Service.Create") {
      const input = args[0] as MetaInput;
      createCalls.push({ ...input });
      const next: Note = {
        ...existing,
        id: "n2",
        title: input.title ?? "四月",
        path: "四月 (2).md",
        tags: input.tags === undefined ? [] : [...input.tags],
        body: input.body ?? "",
        mtime: 500,
      };
      disk = [...disk, next];
      return { ok: true, data: { ...next } };
    }
    if (method === "Service.SaveBody") {
      const input = args[0] as SaveInput;
      saveBodies.push({ ...input });
      const current = disk.find((item) => item.path === input.path && item.id === input.id);
      if (current === undefined) {
        return { ok: false, code: 1001, message: "不在了" };
      }
      if (current.mtime !== input.baseMtime) {
        return { ok: false, code: 2004, message: "改过" };
      }
      const next: Note = { ...current, body: input.body, mtime: current.mtime + 11 };
      disk = disk.map((item) =>
        item.path === next.path && item.id === next.id ? next : item,
      );
      return { ok: true, data: { ...next } };
    }
    if (method === "Service.Delete") {
      const input = args[0] as NoteRefInput;
      deleteCalls.push({ ...input });
      disk = disk.filter((item) => !(item.path === input.path && item.id === input.id));
      return { ok: true, data: null };
    }
    return { ok: false, code: 0, message: "unexpected" };
  });
  try {
    const session = createSession(1);
    assert.equal((await session.api.cache.load()).ok, true);
    const oldRef = { id: "n1", path: "四月.md" };
    const oldTarget: NoteTarget = { id: "n1", path: "四月.md", baseMtime: 111 };
    const first = createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
    const display = `![图](${first.previewUrl}) 草稿`;
    session.workspace.open(oldRef);
    session.editor.setBody(oldRef, display);
    assert.equal(await session.image.upload(oldTarget, first), "done");

    session.autosave.reportConflict(oldTarget, 1001, null);
    const moving = createImageDraft(new File(["image"], "b.png", { type: "image/png" }));
    const movingPending = session.image.upload(oldTarget, moving);
    await movingWaiting;

    assert.equal(await session.autosave.saveAs(), true);
    assert.equal(createCalls.length, 1);
    assert.equal(createCalls[0]?.body, "![图](media/2026/a.png) 草稿");
    const newRef = { id: "n2", path: "四月 (2).md" };
    const createdNote = session.api.cache.confirmed(newRef);
    assert.notEqual(createdNote, undefined);
    assert.equal(createdNote?.mtime, 500);
    assert.equal(session.editor.bodyOf(newRef), display);
    assert.equal(session.editor.hasDraft(oldRef), false);
    assert.deepEqual(session.workspace.get().tabs, [newRef]);
    assert.equal(session.workspace.get().active?.path, "四月 (2).md");
    assert.equal(session.autosave.phaseOf(noteKey(newRef)), "saved");

    const fresh = createImageDraft(new File(["image"], "c.png", { type: "image/png" }));
    const freshPending = session.image.upload(targetOfNote(createdNote!), fresh);
    await newWaiting;

    const failures: string[] = [];
    const removeDeps = {
      api: session.api,
      autosave: session.autosave,
      editor: session.editor,
      image: session.image,
      workspace: session.workspace,
      leaveEditor: () => {},
      prepareBody: () => {},
      reportFailure: (title: string) => {
        failures.push(title);
      },
    };

    await removeNote(oldTarget, removeDeps);
    assert.deepEqual(failures, []);
    assert.equal(deleteCalls.length, 1);
    assert.equal(deleteCalls[0]?.path, "四月.md");
    assert.equal(session.api.cache.get("四月.md"), undefined);
    assert.equal(session.api.cache.confirmed(newRef)?.body, "![图](media/2026/a.png) 草稿");
    assert.equal(session.editor.bodyOf(newRef), display);
    assert.equal(session.editor.hasDraft(newRef), true);
    assert.deepEqual(session.workspace.get().active, newRef);
    assert.equal(session.image.drafts().has(first.previewUrl), true);
    assert.equal(session.image.toDisk(display), "![图](media/2026/a.png) 草稿");

    movingGate.resolve({ ok: true, data: "media/2026/moving.png" });
    assert.equal(await movingPending, "done");

    const updated = `${display}\n再改`;
    session.editor.setBody(newRef, updated);
    session.autosave.touch(targetOfNote(createdNote!));
    const saved = await session.autosave.flushTarget(noteKey(newRef));
    assert.equal(saved.ok, true);
    assert.equal(saveBodies.length, 1);
    assert.deepEqual(saveBodies[0], {
      id: "n2",
      path: "四月 (2).md",
      body: "![图](media/2026/a.png) 草稿\n再改",
      baseMtime: 500,
      gen: 1,
    });
    const latestNew = session.api.cache.confirmed(newRef);
    assert.notEqual(latestNew, undefined);
    assert.equal(latestNew?.mtime, 511);

    await removeNote(targetOfNote(latestNew!), removeDeps);
    assert.deepEqual(failures, []);
    assert.equal(deleteCalls.length, 2);
    assert.equal(deleteCalls[1]?.path, "四月 (2).md");
    assert.equal(session.api.cache.get("四月 (2).md"), undefined);
    assert.deepEqual(session.workspace.get().tabs, []);
    assert.equal(session.editor.hasDraft(newRef), false);

    newGate.resolve({ ok: true, data: "media/2026/late.png" });
    assert.equal(await freshPending, "ignored");
    assert.equal(
      session.image.blockedReason(`![图](${fresh.previewUrl})`),
      "这张图片还没存好，删掉它再试",
    );
    assert.equal(session.image.toDisk(`![图](${fresh.previewUrl})`), null);
    assert.equal(session.image.drafts().has(first.previewUrl), true);
    session.image.markEditorReleased(first.previewUrl);
    session.image.markEditorReleased(fresh.previewUrl);
    session.image.markEditorReleased(moving.previewUrl);
    assert.equal(session.image.drafts().size, 0);
  } finally {
    restore();
    restoreFR();
  }
});

test("轻量目录：加载前保存不会写空正文，失败后改标签保留原文", async () => {
  const row = {id:"a",path:"a.md",title:"a",mtime:123,tags:[],created:"",updated:"",preview:"A"};
  const target = targetOfNote(row);
  const calls: string[] = [];
  let fail = true;
  const restore = installMygo((method) => {
    calls.push(method);
    if (method === "Service.Catalog") return {ok:true,data:{gen:1,notes:[row]}};
    if (method === "Service.ReadNote") return fail ? {ok:false,code:2003} : {ok:true,data:{...row,body:"ABC"}};
    if (method === "Service.UpdateMeta") return {ok:true,data:{...row,body:"ABC",mtime:124,tags:["tag"]}};
    throw new Error(method);
  });
  const session = createSession(1);
  try {
    assert.ok((await session.api.cache.load()).ok);
    assert.equal(session.api.cache.confirmed(row)?.body,undefined);
    const key = noteKey(row);
    assert.equal(session.autosave.phaseOf(key),"saved");
    session.autosave.saveNow(key,target);
    assert.ok(await session.autosave.flush());
    assert.deepEqual(calls,["Service.Catalog"]);
    assert.equal((await session.api.cache.ensure(row)).ok,false);
    fail = false;
    assert.ok((await session.api.updateMeta(target,{tags:["tag"]})).ok);
    assert.equal(session.api.cache.confirmed(row)?.body,"ABC");
    assert.deepEqual(calls,["Service.Catalog","Service.ReadNote","Service.ReadNote","Service.UpdateMeta"]);
  } finally {restore();}
});
