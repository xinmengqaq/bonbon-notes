import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { UpdateCheckResult } from "./update.ts";
import { UPDATE_FAILED_MESSAGE } from "./update.ts";
import type { WorkspaceActionResult } from "./store.ts";
import { createSettingsStore } from "./store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const DONE: WorkspaceActionResult = { status: "done" };
const CANCELLED: WorkspaceActionResult = { status: "cancelled" };
const failed = (message: string): WorkspaceActionResult => ({ status: "failed", message });

test("打开固定回到外观页并清空临时错误；关闭清掉确认框", () => {
  const store = createSettingsStore({ repoUrl: "" });
  assert.equal(store.get().open, false);
  assert.equal(store.get().tab, "appearance");

  store.open();
  store.setTab("about");
  store.requestUnbind();
  assert.equal(store.get().open, true);
  assert.equal(store.get().tab, "about");
  assert.equal(store.get().confirmUnbind, true);

  store.close();
  assert.equal(store.get().open, false);
  assert.equal(store.get().confirmUnbind, false);

  store.open();
  assert.equal(store.get().tab, "appearance");
});

test("仓库为空时检查更新不可用，不发请求也不自动检查", async () => {
  let calls = 0;
  const store = createSettingsStore({
    repoUrl: "",
    checkUpdate: async () => {
      calls += 1;
      return { status: "latest" };
    },
  });

  store.open();
  assert.equal(calls, 0);
  await store.checkUpdate();
  assert.equal(calls, 0);
  assert.deepEqual(store.get().update, { status: "idle" });
});

test("手动检查更新：检查中、已是最新、发现新版本与失败文案", async () => {
  let gate = deferred<UpdateCheckResult>();
  let calls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: () => {
      calls += 1;
      return gate.promise;
    },
  });
  store.open();

  const first = store.checkUpdate();
  assert.deepEqual(store.get().update, { status: "checking" });
  const again = store.checkUpdate();
  assert.equal(calls, 1);

  gate.resolve({ status: "latest" });
  await Promise.all([first, again]);
  assert.deepEqual(store.get().update, { status: "latest" });

  gate = deferred<UpdateCheckResult>();
  const second = store.checkUpdate();
  gate.resolve({
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
  });
  await second;
  assert.deepEqual(store.get().update, {
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
  });

  gate = deferred<UpdateCheckResult>();
  const third = store.checkUpdate();
  gate.resolve({ status: "failed" });
  await third;
  assert.deepEqual(store.get().update, {
    status: "failed",
    message: UPDATE_FAILED_MESSAGE,
  });
});

test("检查更新抛错也降级为同一句失败文案；关闭后迟到结果被忽略", async () => {
  const gate = deferred<UpdateCheckResult>();
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: () => gate.promise,
  });
  store.open();
  const pending = store.checkUpdate();
  store.close();
  gate.resolve({ status: "latest" });
  await pending;
  assert.deepEqual(store.get().update, { status: "checking" });

  store.open();
  assert.deepEqual(store.get().update, { status: "idle" });
  store.close();

  const throwing = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => {
      throw new Error("boom");
    },
  });
  throwing.open();
  await throwing.checkUpdate();
  assert.deepEqual(throwing.get().update, {
    status: "failed",
    message: UPDATE_FAILED_MESSAGE,
  });
});

test("打开外部链接失败在关于页显示后端文案，成功清掉错误", async () => {
  let next: Outcome<unknown> = { ok: false, code: 5003, message: "没能用浏览器打开这个链接" };
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    openExternal: async () => next,
  });
  store.open();

  await store.openExternal("https://github.com/acme/tangzhi");
  assert.equal(store.get().linkError, "没能用浏览器打开这个链接");

  next = { ok: true, data: null };
  await store.openExternal("https://github.com/acme/tangzhi");
  assert.equal(store.get().linkError, null);
});

test("更换工作区：忙碌时忽略关闭与重复点击；取消无错误、失败内联提示、成功收起弹窗", async () => {
  let gate = deferred<WorkspaceActionResult>();
  let calls = 0;
  const store = createSettingsStore({
    changeWorkspace: () => {
      calls += 1;
      return gate.promise;
    },
  });
  store.open();
  store.setTab("workspace");

  const running = store.changeWorkspace();
  assert.equal(store.get().workspaceBusy, "change");
  assert.equal(store.get().workspaceError, null);
  store.close();
  assert.equal(store.get().open, true);
  void store.changeWorkspace();
  assert.equal(calls, 1);

  gate.resolve(CANCELLED);
  await running;
  assert.equal(store.get().open, true);
  assert.equal(store.get().workspaceBusy, null);
  assert.equal(store.get().workspaceError, null);

  gate = deferred<WorkspaceActionResult>();
  const failing = store.changeWorkspace();
  gate.resolve(failed("这个文件夹不能写入，换一个试试"));
  await failing;
  assert.equal(store.get().open, true);
  assert.equal(store.get().workspaceError, "这个文件夹不能写入，换一个试试");

  gate = deferred<WorkspaceActionResult>();
  const done = store.changeWorkspace();
  gate.resolve(DONE);
  await done;
  assert.equal(store.get().open, false);
  assert.equal(store.get().workspaceBusy, null);
  assert.equal(store.get().workspaceError, null);
});

test("解除绑定：先弹确认框；取消不动，确认后走同一忙碌流程，失败留在工作区", async () => {
  let gate = deferred<WorkspaceActionResult>();
  let calls = 0;
  const store = createSettingsStore({
    unbindWorkspace: () => {
      calls += 1;
      return gate.promise;
    },
  });
  store.open();
  store.setTab("workspace");

  store.requestUnbind();
  assert.equal(store.get().confirmUnbind, true);
  store.cancelUnbind();
  assert.equal(store.get().confirmUnbind, false);
  assert.equal(calls, 0);

  store.requestUnbind();
  const running = store.unbindWorkspace();
  assert.equal(store.get().confirmUnbind, false);
  assert.equal(store.get().workspaceBusy, "unbind");
  gate.resolve(failed("配置写不进去"));
  await running;
  assert.equal(store.get().open, true);
  assert.equal(store.get().workspaceBusy, null);
  assert.equal(store.get().workspaceError, "配置写不进去");

  store.requestUnbind();
  gate = deferred<WorkspaceActionResult>();
  const ok = store.unbindWorkspace();
  gate.resolve(DONE);
  await ok;
  assert.equal(store.get().open, false);
});

test("编排函数抛错按通用失败提示处理", async () => {
  const store = createSettingsStore({
    changeWorkspace: async () => {
      throw new Error("boom");
    },
  });
  store.open();
  await store.changeWorkspace();
  assert.equal(store.get().open, true);
  assert.equal(store.get().workspaceError, "出了点问题，请稍后再试");
});
