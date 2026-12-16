import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { BootState, RootInfo } from "../../shared/types.ts";
import { createBootStore } from "./store.ts";

const NO_ROOT: Outcome<BootState> = { ok: true, data: { root: null } };
const HAS_ROOT: Outcome<BootState> = { ok: true, data: { root: "D:\\笔记" } };
const PICKED: Outcome<RootInfo | null> = { ok: true, data: { path: "D:\\笔记" } };
const CANCELLED: Outcome<RootInfo | null> = { ok: true, data: null };

/** 假的后端：每次调用都返回固定的信封，可以中途换掉。 */
function createStore(options: {
  bootState?: Outcome<BootState>;
  pickRoot?: Outcome<RootInfo | null>;
} = {}) {
  return createBootStore({
    bootState: async () => options.bootState ?? NO_ROOT,
    pickRoot: async () => options.pickRoot ?? PICKED,
  });
}

test("没有库根：进首启选夹，没有错误", async () => {
  const store = createStore({ bootState: NO_ROOT });
  assert.deepEqual(store.get(), { status: "loading" });

  await store.load();

  assert.deepEqual(store.get(), { status: "picking", message: null });
});

test("已有库根：直接进库", async () => {
  const store = createStore({ bootState: HAS_ROOT });

  await store.load();

  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记" });
});

test("读启动状态失败：进失败页，带后端文案", async () => {
  const store = createStore({
    bootState: { ok: false, code: 2002, message: "找不到存笔记的位置" },
  });

  await store.load();

  assert.deepEqual(store.get(), { status: "failed", message: "找不到存笔记的位置" });
});

test("取消选夹：停在首启页，不算失败", async () => {
  const store = createStore({ pickRoot: CANCELLED });
  await store.load();

  await store.pick();

  assert.deepEqual(store.get(), { status: "picking", message: null });
});

test("选夹失败：停在首启页，错误跟着显示", async () => {
  const store = createStore({
    pickRoot: { ok: false, code: 2003, message: "这个文件夹读不了" },
  });
  await store.load();

  await store.pick();

  assert.deepEqual(store.get(), { status: "picking", message: "这个文件夹读不了" });
});

test("选夹成功：进库", async () => {
  const store = createStore({ pickRoot: PICKED });
  await store.load();

  await store.pick();

  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记" });
});

test("失败页点重试：先回启动中，再按新的结果走", async () => {
  let outcome: Outcome<BootState> = { ok: false, code: 2002, message: "读不到配置" };
  const store = createBootStore({
    bootState: async () => outcome,
    pickRoot: async () => PICKED,
  });
  const seen: string[] = [];
  store.subscribe(() => {
    seen.push(store.get().status);
  });

  await store.load();
  outcome = HAS_ROOT;
  await store.retry();

  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记" });
  assert.deepEqual(seen, ["failed", "loading", "ready"]);
});

test("启动回滚信号只消费一次，没有恢复动作不提示", async () => {
  const store = createStore({
    bootState: { ok: true, data: { root: "D:\\笔记", recovered: true, pending: ["D:\\故障库"] } },
  });

  await store.load();
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记", recovered: true });
  assert.equal(store.takeRecovered(), true);
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记" });
  assert.equal(store.takeRecovered(), false);

  const quiet = createStore({ bootState: HAS_ROOT });
  await quiet.load();
  assert.equal(quiet.takeRecovered(), false);
});

test("选夹成功返回的恢复信号也进入 ready 并只提示一次", async () => {
  const store = createStore({
    pickRoot: { ok: true, data: { path: "D:\\笔记", recovered: true } },
  });
  await store.load();
  assert.deepEqual(store.get(), { status: "picking", message: null });

  await store.pick();
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\笔记", recovered: true });
  assert.equal(store.takeRecovered(), true);
  const cleared = store.get();
  assert.equal(cleared.status, "ready");
  if (cleared.status === "ready") {
    assert.equal(cleared.root, "D:\\笔记");
    assert.equal(cleared.recovered, undefined);
  }
  assert.equal(store.takeRecovered(), false);
});

test("换工作区成功同步新库根；Root.recovered 走一次性提示", async () => {
  const store = createStore({ bootState: HAS_ROOT });
  await store.load();

  store.setRoot("D:\\新库", true);
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\新库", recovered: true });
  assert.equal(store.takeRecovered(), true);
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\新库" });

  store.setRoot("D:\\另一个库");
  assert.deepEqual(store.get(), { status: "ready", root: "D:\\另一个库" });
});

test("解除绑定后回到首启选夹页，不带旧路径或错误", async () => {
  const store = createStore({ bootState: HAS_ROOT });
  await store.load();

  store.clearRoot();

  assert.deepEqual(store.get(), { status: "picking", message: null });
  assert.equal(store.takeRecovered(), false);
});

test("启动恢复失败且被拦下：选夹页显示失败提示，不当作普通首启也不提示成功", async () => {
  const store = createStore({
    bootState: { ok: true, data: { root: null, pending: ["D:\\故障库"] } },
  });

  await store.load();

  assert.deepEqual(store.get(), { status: "picking", message: messageOf(2008) });
  assert.equal(store.takeRecovered(), false);
});
