import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageDraft } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Outcome } from "../../shared/call.ts";
import type { NoteTarget } from "../../shared/types.ts";
import { createImageStore } from "./store.ts";

const TARGET: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };

function draft(previewUrl = "blob:http://localhost/draft-1", content = "image"): ImageDraft {
  const blob = new Blob([content], { type: "image/png" });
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

const OK: Outcome<string> = { ok: true, data: "media/2026/a.png" };

test("上传前就记下草稿；上传中不阻塞保存、也不写 blob", async () => {
  const gate = deferred<Outcome<string>>();
  const store = createImageStore({ saveImage: () => gate.promise, readBlob: async () => "QUJD" });
  const item = draft();

  const pending = store.upload(TARGET, item);

  assert.equal(store.drafts().get(item.previewUrl), item);
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), null);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);

  gate.resolve(OK);
  await pending;
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), "![图](media/2026/a.png)");
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), null);
});

test("读图与 SaveImage 都用 blob 读出来的 base64，并传发起上传时捕获的目标", async () => {
  const calls: { target: NoteTarget; data: string }[] = [];
  const store = createImageStore({
    saveImage: async (target, data) => {
      calls.push({ target, data });
      return OK;
    },
    readBlob: async () => "QUJD",
  });
  const target: NoteTarget = { id: "same", path: "a.md", baseMtime: 111 };

  await store.upload(target, draft());

  assert.deepEqual(calls, [{ target, data: "QUJD" }]);
});

test("上传失败：原因交给保存失败框，blob 仍然不能落盘", async () => {
  const store = createImageStore({
    saveImage: async () => ({ ok: false, code: 3003, message: "这张图片打不开，换一张试试" }),
    readBlob: async () => "QUJD",
  });
  const item = draft();

  await store.upload(TARGET, item);

  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "这张图片打不开，换一张试试");
  assert.deepEqual(store.blockedFailure(`![图](${item.previewUrl})`), {
    code: 3003,
    message: "这张图片打不开，换一张试试",
  });
});

test("上传失败保留后端错误码，桥失败为 0", async () => {
  const rejected = createImageStore({
    saveImage: async () => ({ ok: false, code: 3001, message: "这个格式的图片用不了" }),
    readBlob: async () => "QUJD",
  });
  const first = draft("blob:http://localhost/a");
  await rejected.upload(TARGET, first);
  assert.deepEqual(rejected.blockedFailure(`![图](${first.previewUrl})`), {
    code: 3001,
    message: "这个格式的图片用不了",
  });

  const bridge = createImageStore({
    saveImage: async () => {
      throw new Error("bridge");
    },
    readBlob: async () => "QUJD",
  });
  const second = draft("blob:http://localhost/b");
  await bridge.upload(TARGET, second);
  assert.equal(bridge.blockedFailure(`![图](${second.previewUrl})`)?.code, 0);
});

test("读 blob 失败算图片打不开", async () => {
  const store = createImageStore({
    saveImage: async () => OK,
    readBlob: async () => {
      throw new Error("bad");
    },
  });
  const item = draft();

  await store.upload(TARGET, item);

  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "这张图片打不开，换一张试试");
});

test("桥抛错按失败处理，不是永远上传中", async () => {
  const store = createImageStore({
    saveImage: async () => {
      throw new Error("bridge");
    },
    readBlob: async () => "QUJD",
  });
  const item = draft();

  await store.upload(TARGET, item);

  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "出了点问题，请稍后再试");
});

test("查不到的 blob 提示删掉再试；普通相对路径不拦", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "" });

  assert.equal(
    store.blockedReason("![图](blob:http://localhost/nope)"),
    "这张图片还没存好，删掉它再试",
  );
  assert.equal(store.blockedReason("![图](media/2026/a.png)"), null);
  assert.equal(store.blockedReason("正文"), null);
});

test("release 拿掉草稿、释放预览地址，迟到的上传结果不记回来", async () => {
  const gate = deferred<Outcome<string>>();
  const store = createImageStore({
    saveImage: () => gate.promise,
    readBlob: async () => "QUJD",
  });
  const item = createImageDraft(new File(["image"], "a.png", { type: "image/png" }));
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pending = store.upload(TARGET, item);
  assert.equal(notified, 1);
  store.release(item.previewUrl);
  store.release(item.previewUrl);

  assert.equal(store.drafts().size, 0);
  assert.equal(notified, 2);

  gate.resolve(OK);
  await pending;
  assert.equal(store.drafts().size, 0);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.equal(notified, 2);
});

test("多草稿：读图中释放旧草稿不再发起 SaveImage，新草稿正常保存相对路径", async () => {
  const oldGate = deferred<Outcome<string>>();
  const newGate = deferred<Outcome<string>>();
  const gates = new Map<string, ReturnType<typeof deferred<Outcome<string>>>>([
    ["old", oldGate],
    ["new", newGate],
  ]);
  const saved: string[] = [];
  const store = createImageStore({
    saveImage: (_target, data) => {
      saved.push(data);
      return gates.get(data)!.promise;
    },
    readBlob: async (blob) => await blob.text(),
  });
  const oldDraft = draft("blob:http://localhost/old", "old");
  const newDraft = draft("blob:http://localhost/new", "new");

  const pendingOld = store.upload(TARGET, oldDraft);
  const pendingNew = store.upload(TARGET, newDraft);
  assert.equal(store.drafts().size, 2);

  // 裁剪/更换后读图还没结束就释放旧草稿：旧任务失效，新草稿和它的预览地址不受影响。
  store.release(oldDraft.previewUrl);
  assert.equal(store.drafts().size, 1);
  assert.equal(store.drafts().get(newDraft.previewUrl), newDraft);

  newGate.resolve({ ok: true, data: "media/2026/new.png" });
  await pendingNew;
  assert.equal(
    store.toDisk(`![新](${newDraft.previewUrl})`),
    "![新](media/2026/new.png)",
  );

  // 旧草稿迟到的读图结果不能发起写入，也不能记回草稿表。
  oldGate.resolve({ ok: true, data: "media/2026/old.png" });
  assert.equal(await pendingOld, "ignored");
  assert.equal(store.drafts().size, 1);
  assert.equal(store.drafts().get(newDraft.previewUrl), newDraft);
  assert.equal(store.toDisk(`![旧](${oldDraft.previewUrl})`), null);
  assert.equal(
    store.toDisk(`![新](${newDraft.previewUrl})`),
    "![新](media/2026/new.png)",
  );
  assert.deepEqual(saved, ["new"]);
});

test("订阅者在上传开始和结束时各收到一次通知", async () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  await store.upload(TARGET, draft());

  assert.equal(notified, 2);
});

test("显示转换与封面地址：相对路径换协议地址，绝对地址原样", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "" });

  assert.equal(store.toDisplay("![图](media/a.png)"), "![图](http://media.localhost/media/a.png)");
  assert.equal(store.coverUrl("covers/a.png"), "http://media.localhost/covers/a.png");
  assert.equal(store.coverUrl(""), "");
  assert.equal(store.coverUrl("data:image/png;base64,QUJD"), "data:image/png;base64,QUJD");
  assert.equal(store.coverUrl("https://example.com/a.png"), "https://example.com/a.png");
});

test("dispose 释放全部草稿并标记已销毁；在途上传迟到结果不写回、也不再发 SaveImage", async () => {
  const gate = deferred<Outcome<string>>();
  let saveCalls = 0;
  const store = createImageStore({
    saveImage: () => {
      saveCalls += 1;
      return gate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const first = draft("blob:http://localhost/first");
  const second = draft("blob:http://localhost/second");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pendingFirst = store.upload(TARGET, first);
  const pendingSecond = store.upload(TARGET, second);
  assert.equal(store.drafts().size, 2);

  store.dispose();
  store.dispose();
  assert.equal(store.isDisposed(), true);
  assert.equal(store.drafts().size, 0);
  assert.equal(notified, 3);
  assert.equal(store.toDisk(`![图](${first.previewUrl})`), null);

  gate.resolve(OK);
  await Promise.all([pendingFirst, pendingSecond]);
  assert.equal(store.drafts().size, 0);
  assert.equal(store.toDisk(`![图](${second.previewUrl})`), null);
  assert.equal(notified, 3);

  await store.upload(TARGET, draft("blob:http://localhost/after"));
  assert.equal(saveCalls, 0);
  assert.equal(store.drafts().size, 0);
});

test("读图期间 dispose：迟到读完不再发起 SaveImage", async () => {
  const gate = deferred<string>();
  let saveCalls = 0;
  const store = createImageStore({
    saveImage: async () => {
      saveCalls += 1;
      return OK;
    },
    readBlob: () => gate.promise,
  });
  const item = draft();

  const pending = store.upload(TARGET, item);
  store.dispose();
  gate.resolve("QUJD");
  await pending;

  assert.equal(saveCalls, 0);
  assert.equal(store.drafts().size, 0);
});

test("读图中释放后不再调用 SaveImage 且不落状态", async () => {
  const readGate = deferred<string>();
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  let saveCalls = 0;
  const store = createImageStore({
    saveImage: async () => {
      saveCalls += 1;
      return OK;
    },
    readBlob: () => {
      readStarted();
      return readGate.promise;
    },
  });
  const item = draft("blob:http://localhost/read-release");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pending = store.upload(TARGET, item);
  await started;
  store.release(item.previewUrl);
  assert.equal(notified, 2);
  readGate.resolve("QUJD");

  assert.equal(await pending, "ignored");
  assert.equal(saveCalls, 0);
  assert.equal(store.drafts().size, 0);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.equal(notified, 2);
});

test("上传中释放后迟到回包不重新激活草稿、不结算状态", async () => {
  const gate = deferred<Outcome<string>>();
  let saveStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    saveStarted = resolve;
  });
  const store = createImageStore({
    saveImage: () => {
      saveStarted();
      return gate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/inflight-release");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pending = store.upload(TARGET, item);
  await started;
  assert.equal(notified, 1);
  store.release(item.previewUrl);
  assert.equal(notified, 2);

  gate.resolve({ ok: true, data: "media/2026/a.png" });
  assert.equal(await pending, "ignored");
  assert.equal(store.drafts().size, 0);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "这张图片还没存好，删掉它再试");
  assert.equal(notified, 2);
});

test("同一预览被新任务取代：旧回包不得覆盖新任务，新任务仍能保存相对路径", async () => {
  const oldGate = deferred<Outcome<string>>();
  const newGate = deferred<Outcome<string>>();
  let oldStarted!: () => void;
  let newStarted!: () => void;
  const oldReady = new Promise<void>((resolve) => {
    oldStarted = resolve;
  });
  const newReady = new Promise<void>((resolve) => {
    newStarted = resolve;
  });
  let calls = 0;
  const store = createImageStore({
    saveImage: () => {
      calls += 1;
      if (calls === 1) {
        oldStarted();
        return oldGate.promise;
      }
      newStarted();
      return newGate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const previewUrl = "blob:http://localhost/replaced";
  const first = draft(previewUrl, "first");
  const second = draft(previewUrl, "second");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pendingFirst = store.upload(TARGET, first);
  await oldReady;
  const pendingSecond = store.upload(TARGET, second);
  await newReady;
  assert.equal(notified, 2);

  newGate.resolve({ ok: true, data: "media/2026/new.png" });
  assert.equal(await pendingSecond, "done");
  assert.equal(store.toDisk(`![图](${previewUrl})`), "![图](media/2026/new.png)");
  assert.equal(store.drafts().get(previewUrl), second);

  oldGate.resolve({ ok: true, data: "media/2026/old.png" });
  assert.equal(await pendingFirst, "ignored");
  assert.equal(store.toDisk(`![图](${previewUrl})`), "![图](media/2026/new.png)");
  assert.equal(store.drafts().get(previewUrl), second);
  assert.equal(notified, 3);
});

test("目标失效：读图后不发 SaveImage 并结算缺失失败，回包后不结算 done", async () => {
  const MISSING = "这篇笔记已经不在文件夹里了";
  const readGate = deferred<string>();
  let readStarted!: () => void;
  const reading = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  let valid = true;
  let saveCalls = 0;
  const store = createImageStore({
    saveImage: async () => {
      saveCalls += 1;
      return OK;
    },
    readBlob: () => {
      readStarted();
      return readGate.promise;
    },
    targetValid: () => valid,
  });
  const first = draft("blob:http://localhost/target-gone-read");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pendingFirst = store.upload(TARGET, first);
  await reading;
  valid = false;
  readGate.resolve("QUJD");
  assert.equal(await pendingFirst, "failed");
  assert.equal(saveCalls, 0);
  assert.equal(notified, 2);
  assert.equal(store.blockedReason(`![图](${first.previewUrl})`), MISSING);
  assert.deepEqual(store.blockedFailure(`![图](${first.previewUrl})`), {
    code: 1001,
    message: MISSING,
  });
  assert.equal(store.toDisk(`![图](${first.previewUrl})`), null);
  assert.equal(store.drafts().size, 1);

  const responseGate = deferred<Outcome<string>>();
  let responseStarted!: () => void;
  const waitingResponse = new Promise<void>((resolve) => {
    responseStarted = resolve;
  });
  const secondStore = createImageStore({
    saveImage: () => {
      responseStarted();
      return responseGate.promise;
    },
    readBlob: async () => "QUJD",
    targetValid: () => valid,
  });
  valid = true;
  let secondNotified = 0;
  secondStore.subscribe(() => {
    secondNotified += 1;
  });
  const second = draft("blob:http://localhost/target-gone-response");
  const pendingSecond = secondStore.upload(TARGET, second);
  await waitingResponse;
  valid = false;
  responseGate.resolve({ ok: true, data: "media/2026/gone.png" });

  assert.equal(await pendingSecond, "failed");
  assert.equal(secondStore.blockedReason(`![图](${second.previewUrl})`), MISSING);
  assert.deepEqual(secondStore.blockedFailure(`![图](${second.previewUrl})`), {
    code: 1001,
    message: MISSING,
  });
  assert.equal(secondStore.toDisk(`![图](${second.previewUrl})`), null);
  assert.equal(secondNotified, 2);
  assert.equal(secondStore.drafts().size, 1);
});

test("编辑器已释放但草稿仍共享引用时保留，最后引用消失只回收一次", async () => {
  const referenced = new Set<string>();
  const store = createImageStore({
    saveImage: async () => OK,
    readBlob: async () => "QUJD",
    previewReferenced: (url) => referenced.has(url),
  });
  const item = draft("blob:http://localhost/shared");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  await store.upload(TARGET, item);
  assert.equal(notified, 2);

  // 还没有 md-blockkit 的释放回调：草稿已不再引用也不能提前回收。
  store.cleanupReleased();
  assert.equal(store.drafts().get(item.previewUrl), item);
  assert.equal(notified, 2);

  referenced.add(item.previewUrl);
  store.markEditorReleased(item.previewUrl);
  store.cleanupReleased();
  assert.equal(store.drafts().get(item.previewUrl), item);
  assert.equal(notified, 2);

  referenced.delete(item.previewUrl);
  store.cleanupReleased();
  assert.equal(store.drafts().size, 0);
  assert.equal(notified, 3);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);

  store.cleanupReleased();
  store.markEditorReleased(item.previewUrl);
  store.release(item.previewUrl);
  store.dispose();
  assert.equal(notified, 3);
});

test("cancelTarget 只取消在途任务：保留已完成映射与失败原因，不误伤同 id 其他路径", async () => {
  const UNKNOWN = "这张图片还没存好，删掉它再试";
  const readGate = deferred<string>();
  let saveCalls = 0;
  const readingStore = createImageStore({
    saveImage: async () => {
      saveCalls += 1;
      return OK;
    },
    readBlob: () => readGate.promise,
  });
  const reading = draft("blob:http://localhost/cancel-reading");
  const pendingReading = readingStore.upload(TARGET, reading);
  readingStore.cancelTarget(TARGET);
  readingStore.cancelTarget(TARGET);
  assert.equal(
    readingStore.blockedReason(`![图](${reading.previewUrl})`),
    UNKNOWN,
  );
  readGate.resolve("QUJD");
  assert.equal(await pendingReading, "ignored");
  assert.equal(saveCalls, 0);
  assert.equal(readingStore.drafts().get(reading.previewUrl), reading);

  const store = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/done.png" }),
    readBlob: async () => "QUJD",
  });
  const done = draft("blob:http://localhost/cancel-done");
  const sibling = draft("blob:http://localhost/sibling");
  const SIBLING_TARGET: NoteTarget = { id: "n1", path: "n1b.md", baseMtime: 222 };
  await store.upload(TARGET, done);
  await store.upload(SIBLING_TARGET, sibling);

  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  store.cancelTarget(TARGET);
  store.cancelTarget(TARGET);
  assert.equal(store.toDisk(`![图](${done.previewUrl})`), "![图](media/2026/done.png)");
  assert.equal(
    store.toDisk(`![图](${sibling.previewUrl})`),
    "![图](media/2026/done.png)",
  );
  assert.equal(store.drafts().size, 2);
  assert.equal(notified, 0);

  store.cancelTarget(SIBLING_TARGET);
  assert.equal(store.toDisk(`![图](${done.previewUrl})`), "![图](media/2026/done.png)");
  assert.equal(
    store.toDisk(`![图](${sibling.previewUrl})`),
    "![图](media/2026/done.png)",
  );
  assert.equal(store.drafts().size, 2);
  assert.equal(notified, 0);

  const failedStore = createImageStore({
    saveImage: async () => ({ ok: false, code: 3003, message: "这张图片打不开，换一张试试" }),
    readBlob: async () => "QUJD",
  });
  const failed = draft("blob:http://localhost/cancel-failed");
  await failedStore.upload(TARGET, failed);
  failedStore.cancelTarget(TARGET);
  assert.deepEqual(failedStore.blockedFailure(`![图](${failed.previewUrl})`), {
    code: 3003,
    message: "这张图片打不开，换一张试试",
  });

  const saveGate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const savingStore = createImageStore({
    saveImage: () => {
      started();
      return saveGate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const saving = draft("blob:http://localhost/cancel-saving");
  const body = `![图](${saving.previewUrl})`;
  const pendingSaving = savingStore.upload(TARGET, saving);
  await waiting;
  savingStore.cancelTarget(TARGET);
  assert.equal(savingStore.blockedReason(body), UNKNOWN);
  assert.equal(savingStore.toDisk(body), null);
  saveGate.resolve(OK);
  assert.equal(await pendingSaving, "ignored");
  assert.equal(savingStore.blockedReason(body), UNKNOWN);
  assert.equal(savingStore.toDisk(body), null);

  // 同 id 其他路径的在途任务不能被这个目标的取消误伤。
  const siblingGate = deferred<Outcome<string>>();
  let siblingStarted!: () => void;
  const siblingWaiting = new Promise<void>((resolve) => {
    siblingStarted = resolve;
  });
  const siblingStore = createImageStore({
    saveImage: () => {
      siblingStarted();
      return siblingGate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const siblingSaving = draft("blob:http://localhost/cancel-sibling-saving");
  const siblingPending = siblingStore.upload(SIBLING_TARGET, siblingSaving);
  await siblingWaiting;
  siblingStore.cancelTarget(TARGET);
  siblingGate.resolve(OK);
  assert.equal(await siblingPending, "done");
  assert.equal(
    siblingStore.toDisk(`![图](${siblingSaving.previewUrl})`),
    "![图](media/2026/a.png)",
  );
});

test("retarget 推进记录与任务目标、不清完成态；保存中按新路径取消才生效", async () => {
  const doneStore = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const done = draft("blob:http://localhost/retarget-done");
  const doneBody = `![图](${done.previewUrl})`;
  await doneStore.upload(TARGET, done);
  const moved: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  doneStore.retarget(TARGET, moved);
  assert.equal(doneStore.toDisk(doneBody), "![图](media/2026/a.png)");
  doneStore.cancelTarget(TARGET);
  doneStore.cancelTarget(moved);
  assert.equal(doneStore.toDisk(doneBody), "![图](media/2026/a.png)");

  const gate = deferred<Outcome<string>>();
  let started!: () => void;
  const startedPromise = new Promise<void>((resolve) => {
    started = resolve;
  });
  const store = createImageStore({
    saveImage: () => {
      started();
      return gate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/retarget");
  const body = `![图](${item.previewUrl})`;
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pending = store.upload(TARGET, item);
  await startedPromise;
  const next: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  store.retarget(TARGET, next);
  store.cancelTarget(TARGET);
  assert.equal(store.blockedReason(body), null);
  store.cancelTarget(next);
  assert.equal(store.blockedReason(body), "这张图片还没存好，删掉它再试");
  gate.resolve(OK);

  assert.equal(await pending, "ignored");
  assert.equal(store.toDisk(body), null);
  assert.equal(store.drafts().get(item.previewUrl), item);
  assert.equal(notified, 1);
  store.cancelTarget(TARGET);
  store.cancelTarget(next);
  assert.equal(notified, 1);
});

test("成功结果只接受相对媒体路径：blob/data/绝对/穿越/反斜杠按失败处理", async () => {
  const bad: unknown[] = [
    "blob:http://localhost/a.png",
    "data:image/png;base64,QUJD",
    "https://example.com/a.png",
    "/media/a.png",
    "//server/media/a.png",
    "../media/a.png",
    "media/../a.png",
    "media/./a.png",
    "C:\\media\\a.png",
    "media\\a.png",
    "",
    " media/a.png",
    "media/a.png ",
    null,
    42,
  ];
  for (const [index, value] of bad.entries()) {
    const store = createImageStore({
      saveImage: async () => ({ ok: true, data: value as string }),
      readBlob: async () => "QUJD",
    });
    const item = draft(`blob:http://localhost/bad-${index}`);
    assert.equal(await store.upload(TARGET, item), "failed", `value=${String(value)}`);
    assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
    assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "出了点问题，请稍后再试");
  }

  for (const value of ["media/2026/a.png", ".bonbon-notes/media/2026/b.png"]) {
    const store = createImageStore({
      saveImage: async () => ({ ok: true, data: value }),
      readBlob: async () => "QUJD",
    });
    const item = draft(`blob:http://localhost/good-${value}`);
    assert.equal(await store.upload(TARGET, item), "done");
    assert.equal(store.toDisk(`![图](${item.previewUrl})`), `![图](${value})`);
    assert.equal(store.blockedReason(`![图](${item.previewUrl})`), null);
  }
});

test("上传失败后修正：移除失败引用或换新图后正常保存相对路径，旧草稿释放不误伤新图", async () => {
  const store = createImageStore({
    saveImage: async (_target, data) =>
      data === "bad"
        ? { ok: false, code: 3003, message: "这张图片打不开，换一张试试" }
        : { ok: true, data: "media/2026/ok.png" },
    readBlob: async (blob) => await blob.text(),
  });
  const broken = draft("blob:http://localhost/broken", "bad");
  assert.equal(await store.upload(TARGET, broken), "failed");
  const brokenBody = `![图](${broken.previewUrl})`;
  assert.equal(store.blockedReason(brokenBody), "这张图片打不开，换一张试试");
  assert.equal(store.toDisk(brokenBody), null);

  // 修正一：删掉失败的图片引用后不再阻塞保存。
  assert.equal(store.blockedReason("正文"), null);
  assert.equal(store.toDisk("正文"), "正文");

  // 修正二：换一张能上传的图，保存时写入相对路径。
  const good = draft("blob:http://localhost/good", "good");
  assert.equal(await store.upload(TARGET, good), "done");
  const body = `![新图](${good.previewUrl})`;
  assert.equal(store.toDisk(body), "![新图](media/2026/ok.png)");
  assert.equal(store.blockedReason(body), null);

  store.release(broken.previewUrl);
  assert.equal(store.toDisk(body), "![新图](media/2026/ok.png)");
  assert.equal(store.drafts().get(good.previewUrl), good);
});

test("同一预览上传失败后重试：新任务成功，旧任务不能覆盖状态", async () => {
  const firstGate = deferred<Outcome<string>>();
  const secondGate = deferred<Outcome<string>>();
  let firstStarted!: () => void;
  let secondStarted!: () => void;
  const firstReady = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const secondReady = new Promise<void>((resolve) => {
    secondStarted = resolve;
  });
  let calls = 0;
  const store = createImageStore({
    saveImage: () => {
      calls += 1;
      if (calls === 1) {
        firstStarted();
        return firstGate.promise;
      }
      secondStarted();
      return secondGate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/retry-same-preview");
  const body = `![图](${item.previewUrl})`;

  const first = store.upload(TARGET, item);
  await firstReady;
  const second = store.upload(TARGET, item);
  await secondReady;

  firstGate.resolve({ ok: false, code: 3003, message: "这张图片打不开，换一张试试" });
  assert.equal(await first, "ignored");
  assert.equal(store.toDisk(body), null);

  secondGate.resolve({ ok: true, data: "media/2026/retry.png" });
  assert.equal(await second, "done");
  assert.equal(store.toDisk(body), "![图](media/2026/retry.png)");
  assert.equal(store.blockedReason(body), null);
});

test("syncEditorBody 只把真实图片引用当作重新引用：普通文本/代码块/注释里的同串不算", async () => {
  const referenced = new Set<string>();
  const makeStore = () =>
    createImageStore({
      saveImage: async () => OK,
      readBlob: async () => "QUJD",
      previewReferenced: (url) => referenced.has(url),
    });
  const textCases = (url: string) => [
    `普通文本 ${url}`,
    `\`\`\`md\n![图](${url})\n\`\`\``,
    `行内 \`![图](${url})\` 文本`,
    `<!-- ![图](${url}) -->`,
  ].join("\n\n");
  const imageCases = (url: string) => [`![图](${url})`, `<img src="${url}" alt="图">`];

  for (const body of textCases("blob:http://localhost/sync-text")) {
    const store = makeStore();
    const item = draft("blob:http://localhost/sync-text");
    await store.upload(TARGET, item);
    referenced.add(item.previewUrl);
    store.markEditorReleased(item.previewUrl);
    assert.equal(store.drafts().has(item.previewUrl), true);
    referenced.delete(item.previewUrl);
    store.syncEditorBody(body);
    store.cleanupReleased();
    assert.equal(store.drafts().has(item.previewUrl), false, body);
  }

  for (const body of imageCases("blob:http://localhost/sync-image")) {
    const store = makeStore();
    const item = draft("blob:http://localhost/sync-image");
    await store.upload(TARGET, item);
    referenced.add(item.previewUrl);
    store.markEditorReleased(item.previewUrl);
    referenced.delete(item.previewUrl);
    store.syncEditorBody(body);
    store.cleanupReleased();
    assert.equal(store.drafts().has(item.previewUrl), true, body);
    store.markEditorReleased(item.previewUrl);
    assert.equal(store.drafts().has(item.previewUrl), false, body);
  }
});

test("读图期间 retarget 推进路径与版本：SaveImage 使用新目标成功", async () => {
  const readGate = deferred<string>();
  let readStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    readStarted = resolve;
  });
  const calls: NoteTarget[] = [];
  const store = createImageStore({
    saveImage: async (target) => {
      calls.push(target);
      return OK;
    },
    readBlob: () => {
      readStarted();
      return readGate.promise;
    },
  });
  const item = draft("blob:http://localhost/read-retarget");
  const pending = store.upload(TARGET, item);
  await started;
  const next: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  store.retarget(TARGET, next);
  readGate.resolve("QUJD");

  assert.equal(await pending, "done");
  assert.deepEqual(calls, [next]);
  assert.equal(
    store.toDisk(`![图](${item.previewUrl})`),
    "![图](media/2026/a.png)",
  );
});

test("SaveImage 首回包 2004 且目标经 retarget 推进：用当前目标重试一次成功", async () => {
  const firstGate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const calls: NoteTarget[] = [];
  let count = 0;
  const store = createImageStore({
    saveImage: (target) => {
      calls.push(target);
      count += 1;
      if (count === 1) {
        started();
        return firstGate.promise;
      }
      return Promise.resolve({ ok: true, data: "media/2026/retry.png" });
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/retry-2004");
  const body = `![图](${item.previewUrl})`;
  const pending = store.upload(TARGET, item);
  await waiting;
  const next: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  store.retarget(TARGET, next);
  firstGate.resolve({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" });

  assert.equal(await pending, "done");
  assert.deepEqual(calls, [TARGET, next]);
  assert.equal(store.toDisk(body), "![图](media/2026/retry.png)");
  assert.equal(store.blockedReason(body), null);
});

test("无目标推进的 2004 不重试，保留失败状态", async () => {
  let calls = 0;
  const store = createImageStore({
    saveImage: async () => {
      calls += 1;
      return { ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" };
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/2004-no-retry");
  assert.equal(await store.upload(TARGET, item), "failed");
  assert.equal(calls, 1);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.deepEqual(store.blockedFailure(`![图](${item.previewUrl})`), {
    code: 2004,
    message: "这篇笔记被别的程序改过，这次没有保存",
  });
});

test("目标推进后的重试只做一次：再次 2004 明确失败，不再无限重试", async () => {
  const firstGate = deferred<Outcome<string>>();
  const secondGate = deferred<Outcome<string>>();
  let firstStarted!: () => void;
  let secondStarted!: () => void;
  const firstWaiting = new Promise<void>((resolve) => {
    firstStarted = resolve;
  });
  const secondWaiting = new Promise<void>((resolve) => {
    secondStarted = resolve;
  });
  const calls: NoteTarget[] = [];
  let count = 0;
  const store = createImageStore({
    saveImage: (target) => {
      calls.push(target);
      count += 1;
      if (count === 1) {
        firstStarted();
        return firstGate.promise;
      }
      secondStarted();
      return secondGate.promise;
    },
    readBlob: async () => "QUJD",
  });
  const item = draft("blob:http://localhost/2004-twice");
  const next: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  const pending = store.upload(TARGET, item);
  await firstWaiting;
  store.retarget(TARGET, next);
  firstGate.resolve({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" });
  await secondWaiting;
  assert.deepEqual(calls, [TARGET, next]);
  secondGate.resolve({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" });

  assert.equal(await pending, "failed");
  assert.equal(calls.length, 2);
  assert.deepEqual(store.blockedFailure(`![图](${item.previewUrl})`), {
    code: 2004,
    message: "这篇笔记被别的程序改过，这次没有保存",
  });
});

test("首回包 2004 后目标已失效应结算缺失失败，不再重试", async () => {
  const firstGate = deferred<Outcome<string>>();
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  let valid = true;
  let calls = 0;
  const store = createImageStore({
    saveImage: () => {
      calls += 1;
      started();
      return firstGate.promise;
    },
    readBlob: async () => "QUJD",
    targetValid: () => valid,
  });
  const item = draft("blob:http://localhost/2004-invalid");
  const pending = store.upload(TARGET, item);
  await waiting;
  store.retarget(TARGET, { id: "n1", path: "改名.md", baseMtime: 222 });
  valid = false;
  firstGate.resolve({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" });

  assert.equal(await pending, "failed");
  assert.equal(calls, 1);
  assert.deepEqual(store.blockedFailure(`![图](${item.previewUrl})`), {
    code: 1001,
    message: "这篇笔记已经不在文件夹里了",
  });
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
});

test("外部图片显示与保存往返：保留原引用，内部引用仍是库根相对路径", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const body = [
    "![内部](media/a.png)",
    "![外图](./assets/冯·诺依曼体系结构.png)",
    '<img src="assets/图 1.png?raw=1#f">',
    "![越界](../../outside.png)",
  ].join("\n");
  const shown = store.toDisplay(body, "笔记/01-存储程序原理.md");
  assert.equal(
    shown,
    [
      "![内部](http://media.localhost/media/a.png)",
      "![外图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%E5%86%AF%C2%B7%E8%AF%BA%E4%BE%9D%E6%9B%BC%E4%BD%93%E7%B3%BB%E7%BB%93%E6%9E%84.png)",
      '<img src="http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%E5%9B%BE%201.png?raw=1#f">',
      "![越界](../../outside.png)",
    ].join("\n"),
  );
  assert.equal(store.toDisk(shown, "笔记/01-存储程序原理.md"), body);
});

test("逆映射按笔记路径隔离，改名迁移、旧路径与销毁后不外泄", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const original = "![外图](./assets/a.png)";
  const shown = store.toDisplay(original, "笔记/a.md");
  assert.equal(shown, "![外图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/a.png)");
  // 映射缺省：按传入笔记目录兜底算相对路径（编码安全，不带 ./ 归一）。
  assert.equal(store.toDisk(shown, "笔记/b.md"), "![外图](assets/a.png)");
  assert.equal(store.toDisk(shown, "根.md"), "![外图](%E7%AC%94%E8%AE%B0/assets/a.png)");

  store.retarget(
    { id: "n1", path: "笔记/a.md" },
    { id: "n1", path: "笔记/b.md", baseMtime: 222 },
  );
  assert.equal(store.toDisk(shown, "笔记/b.md"), original);
  assert.equal(store.toDisk(shown, "笔记/a.md"), "![外图](assets/a.png)");

  store.dispose();
  assert.equal(store.toDisk(shown, "笔记/b.md"), "![外图](assets/a.png)");
});

test("forgetPath 只清指定笔记的逆映射，其他路径不受影响", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const originalA = "![a](./assets/a.png)";
  const originalB = "![b](./assets/b.png)";
  const shownA = store.toDisplay(originalA, "笔记/a.md");
  const shownB = store.toDisplay(originalB, "笔记/b.md");
  store.forgetPath("笔记/a.md");
  assert.equal(store.toDisk(shownA, "笔记/a.md"), "![a](assets/a.png)");
  assert.equal(store.toDisk(shownB, "笔记/b.md"), originalB);
});

test("同一显示地址复制粘贴多次复用同一原引用，不按出现顺序丢失", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const original = "![原](./assets/a.png)";
  const shown = store.toDisplay(original, "笔记/a.md");
  const display = "http://media.localhost/%E7%AC%94%E8%AE%B0/assets/a.png";
  const duplicated = `${shown}\n![复制](${display})`;
  assert.equal(
    store.toDisk(duplicated, "笔记/a.md"),
    "![原](./assets/a.png)\n![复制](./assets/a.png)",
  );
  store.dispose();
});

test("同一显示地址的不同原写法按出现顺序精确保留，额外复制粘贴复用最后一个原引用", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const original = "![a](./assets/x.png)\n![b](assets/x.png)";
  const shown = store.toDisplay(original, "笔记/a.md");
  assert.equal(store.toDisk(shown, "笔记/a.md"), original);

  const display = "http://media.localhost/%E7%AC%94%E8%AE%B0/assets/x.png";
  const duplicated = `${shown}\n![c](${display})`;
  assert.equal(
    store.toDisk(duplicated, "笔记/a.md"),
    `${original}\n![c](assets/x.png)`,
  );
  store.dispose();
});

test("缺原引用映射时回退路径编码安全：中文/空格/百分号只编码一次，字面 %252E%252E 不穿越", () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  const raw = "![图](assets/%E5%9B%9B%20%E6%9C%88.png?raw=1#f)";
  const shown = store.toDisplay(raw, "笔记/a.md");
  store.forgetPath("笔记/a.md");
  assert.equal(store.toDisk(shown, "笔记/a.md"), raw);

  const literal = "![图](assets/%2520.png)";
  const shownLiteral = store.toDisplay(literal, "笔记/a.md");
  assert.equal(
    shownLiteral,
    "![图](http://media.localhost/%E7%AC%94%E8%AE%B0/assets/%2520.png)",
  );
  assert.equal(store.toDisk(shownLiteral, "笔记/a.md"), literal);

  const dots = "![图](assets/%252E%252E/x.png)";
  const shownDots = store.toDisplay(dots, "笔记/sub/a.md");
  store.forgetPath("笔记/sub/a.md");
  assert.equal(store.toDisk(shownDots, "笔记/sub/a.md"), dots);
  store.dispose();
});
