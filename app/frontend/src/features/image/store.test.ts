import assert from "node:assert/strict";
import { test } from "node:test";
import { createImageDraft } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Outcome } from "../../shared/call.ts";
import { createImageStore } from "./store.ts";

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

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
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

  const pending = store.upload("n1", item);

  assert.equal(store.drafts().get(item.previewUrl), item);
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), null);
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);

  gate.resolve(OK);
  await pending;
  assert.equal(store.toDisk(`![图](${item.previewUrl})`), "![图](media/2026/a.png)");
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), null);
});

test("读图与 SaveImage 都用 blob 读出来的 base64", async () => {
  const calls: { id: string; data: string }[] = [];
  const store = createImageStore({
    saveImage: async (id, data) => {
      calls.push({ id, data });
      return OK;
    },
    readBlob: async () => "QUJD",
  });

  await store.upload("n1", draft());

  assert.deepEqual(calls, [{ id: "n1", data: "QUJD" }]);
});

test("上传失败：原因交给保存失败框，blob 仍然不能落盘", async () => {
  const store = createImageStore({
    saveImage: async () => ({ ok: false, code: 3003, message: "这张图片打不开，换一张试试" }),
    readBlob: async () => "QUJD",
  });
  const item = draft();

  await store.upload("n1", item);

  assert.equal(store.toDisk(`![图](${item.previewUrl})`), null);
  assert.equal(store.blockedReason(`![图](${item.previewUrl})`), "这张图片打不开，换一张试试");
});

test("读 blob 失败算图片打不开", async () => {
  const store = createImageStore({
    saveImage: async () => OK,
    readBlob: async () => {
      throw new Error("bad");
    },
  });
  const item = draft();

  await store.upload("n1", item);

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

  await store.upload("n1", item);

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

  const pending = store.upload("n1", item);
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

test("多草稿：分别上传，释放旧草稿不误伤新草稿，迟到结果不写回", async () => {
  const oldGate = deferred<Outcome<string>>();
  const newGate = deferred<Outcome<string>>();
  const gates = new Map<string, ReturnType<typeof deferred<Outcome<string>>>>([
    ["old", oldGate],
    ["new", newGate],
  ]);
  const saved: string[] = [];
  const store = createImageStore({
    saveImage: (_id, data) => {
      saved.push(data);
      return gates.get(data)!.promise;
    },
    readBlob: async (blob) => await blob.text(),
  });
  const oldDraft = draft("blob:http://localhost/old", "old");
  const newDraft = draft("blob:http://localhost/new", "new");

  const pendingOld = store.upload("n1", oldDraft);
  const pendingNew = store.upload("n1", newDraft);
  assert.equal(store.drafts().size, 2);

  // 裁剪/更换后旧草稿释放，新草稿和它的预览地址不受影响。
  store.release(oldDraft.previewUrl);
  assert.equal(store.drafts().size, 1);
  assert.equal(store.drafts().get(newDraft.previewUrl), newDraft);

  newGate.resolve({ ok: true, data: "media/2026/new.png" });
  await pendingNew;
  assert.equal(
    store.toDisk(`![新](${newDraft.previewUrl})`),
    "![新](media/2026/new.png)",
  );

  // 旧草稿迟到的上传结果不能记回来，也不能盖掉新草稿的映射。
  oldGate.resolve({ ok: true, data: "media/2026/old.png" });
  await pendingOld;
  assert.equal(store.drafts().size, 1);
  assert.equal(store.drafts().get(newDraft.previewUrl), newDraft);
  assert.equal(store.toDisk(`![旧](${oldDraft.previewUrl})`), null);
  assert.equal(
    store.toDisk(`![新](${newDraft.previewUrl})`),
    "![新](media/2026/new.png)",
  );
  assert.deepEqual(saved.sort(), ["new", "old"]);
});

test("订阅者在上传开始和结束时各收到一次通知", async () => {
  const store = createImageStore({ saveImage: async () => OK, readBlob: async () => "QUJD" });
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  await store.upload("n1", draft());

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

test("dispose 释放全部草稿；在途上传迟到结果不写回", async () => {
  const gate = deferred<Outcome<string>>();
  const store = createImageStore({ saveImage: () => gate.promise, readBlob: async () => "QUJD" });
  const first = draft("blob:http://localhost/first");
  const second = draft("blob:http://localhost/second");
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  const pendingFirst = store.upload("n1", first);
  const pendingSecond = store.upload("n1", second);
  assert.equal(store.drafts().size, 2);

  store.dispose();
  assert.equal(store.drafts().size, 0);
  assert.equal(notified, 3);
  assert.equal(store.toDisk(`![图](${first.previewUrl})`), null);

  gate.resolve(OK);
  await Promise.all([pendingFirst, pendingSecond]);
  assert.equal(store.drafts().size, 0);
  assert.equal(store.toDisk(`![图](${second.previewUrl})`), null);
  assert.equal(notified, 3);
});
