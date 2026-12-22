import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { CreateFolderData } from "../../shared/types.ts";
import { createFolderDialogStore } from "./folderDialog.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const CLOSED = {
  open: false,
  parent: null,
  name: "",
  pending: false,
  error: null,
  errorField: null,
};

test("打开新建文件夹弹窗：位置按传入值初始化，名称与错误清空", () => {
  const store = createFolderDialogStore(async () => ({ ok: true, data: { path: "工作/新" } }));
  store.open("工作/会议记录");
  assert.deepEqual(store.get(), {
    open: true,
    parent: "工作/会议记录",
    name: "",
    pending: false,
    error: null,
    errorField: null,
  });
  store.setName("新文件夹");
  store.close();
  store.open();
  assert.deepEqual(store.get(), {
    open: true,
    parent: "",
    name: "",
    pending: false,
    error: null,
    errorField: null,
  });
  store.close();
  assert.deepEqual(store.get(), CLOSED);
});

test("成功后关闭并返回真实路径；请求带父目录与名称", async () => {
  const calls: { parent: string; name: string }[] = [];
  const store = createFolderDialogStore(async (parent, name) => {
    calls.push({ parent, name });
    return { ok: true, data: { path: parent === "" ? name : `${parent}/${name}` } };
  });
  store.open("工作/会议记录");
  store.setName("新文件夹");
  const path = await store.submit();

  assert.equal(path, "工作/会议记录/新文件夹");
  assert.deepEqual(calls, [{ parent: "工作/会议记录", name: "新文件夹" }]);
  assert.deepEqual(store.get(), CLOSED);
});

test("跨目录多选（parent=null）未选位置不能提交，不调用创建接口", async () => {
  let calls = 0;
  const store = createFolderDialogStore(async () => {
    calls += 1;
    return { ok: true, data: { path: "新" } };
  });
  store.open(null);
  store.setName("新文件夹");
  assert.equal(await store.submit(), null);
  assert.equal(calls, 0);
  assert.equal(store.get().open, true);
  assert.equal(store.get().pending, false);

  store.setParent("学习");
  assert.equal(await store.submit(), "新");
  assert.equal(calls, 1);
});

test("重名 1005、空名 1002、超长 1003 按名称字段显示；失败保持打开、保留位置与输入", async () => {
  for (const [code, message] of [
    [1005, "这个名字已经存在，换一个试试"],
    [1002, "给这一页起个名字"],
    [1003, "标题不能超过 80 个字符"],
  ] as const) {
    const store = createFolderDialogStore(async () => ({ ok: false, code, message }));
    store.open("工作");
    store.setName("会议记录");
    const path = await store.submit();

    assert.equal(path, null);
    assert.equal(store.get().open, true);
    assert.equal(store.get().pending, false);
    assert.equal(store.get().parent, "工作");
    assert.equal(store.get().name, "会议记录");
    assert.equal(store.get().error, message);
    assert.equal(store.get().errorField, "name");

    store.setName("会议记录二");
    assert.equal(store.get().error, null);
    assert.equal(store.get().errorField, null);
  }
});

test("父目录失效 1001 按位置字段显示；其他错误放底部；改位置清掉错误", async () => {
  const missingStore = createFolderDialogStore(async () => ({
    ok: false,
    code: 1001,
    message: "这篇笔记已经不在文件夹里了",
  }));
  missingStore.open("工作/旧");
  missingStore.setName("新文件夹");
  assert.equal(await missingStore.submit(), null);
  assert.equal(missingStore.get().errorField, "location");
  missingStore.setParent("工作");
  assert.equal(missingStore.get().error, null);
  assert.equal(missingStore.get().errorField, null);

  const failed = createFolderDialogStore(async () => ({
    ok: false,
    code: 2005,
    message: "磁盘空间不足，请清理后重试",
  }));
  failed.open("");
  failed.setName("新文件夹");
  assert.equal(await failed.submit(), null);
  assert.equal(failed.get().errorField, null);
  assert.equal(failed.get().error, "磁盘空间不足，请清理后重试");
});

test("提交中不能重复提交、改位置、改名称或关闭；抛错与畸形成功响应都不伪造成功", async () => {
  const gate = deferred<Outcome<CreateFolderData>>();
  let calls = 0;
  const store = createFolderDialogStore(() => {
    calls += 1;
    return gate.promise;
  });
  store.open("工作");
  store.setName("新文件夹");
  const first = store.submit();
  assert.equal(store.get().pending, true);
  store.setParent("学习");
  store.setName("别的");
  store.close();
  assert.equal(await store.submit(), null);
  assert.equal(calls, 1);
  assert.equal(store.get().open, true);
  assert.equal(store.get().parent, "工作");
  assert.equal(store.get().name, "新文件夹");

  gate.resolve({ ok: true, data: { path: "工作/新文件夹" } });
  assert.equal(await first, "工作/新文件夹");
  assert.deepEqual(store.get(), CLOSED);

  const thrown = createFolderDialogStore(async () => {
    throw new Error("bridge gone");
  });
  thrown.open("");
  thrown.setName("新文件夹");
  assert.equal(await thrown.submit(), null);
  assert.equal(thrown.get().open, true);
  assert.equal(thrown.get().error, "出了点问题，请稍后再试");
  assert.equal(thrown.get().errorField, null);

  const malformed = createFolderDialogStore(async () => ({ ok: true, data: { path: "" } }));
  malformed.open("");
  malformed.setName("新文件夹");
  assert.equal(await malformed.submit(), null);
  assert.equal(malformed.get().open, true);
  assert.equal(malformed.get().pending, false);
  assert.equal(malformed.get().errorField, null);
});

test("关闭后提交不发请求", async () => {
  let calls = 0;
  const store = createFolderDialogStore(async () => {
    calls += 1;
    return { ok: true, data: { path: "新" } };
  });
  store.open("");
  store.setName("新");
  store.close();
  assert.equal(await store.submit(), null);
  assert.equal(calls, 0);
});
