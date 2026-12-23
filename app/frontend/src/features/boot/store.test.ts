import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { BootState, RootInfo } from "../../shared/types.ts";
import { createBootStore } from "./store.ts";
import type { BootView } from "./store.ts";

const NO_ROOT: Outcome<BootState> = {
  ok: true,
  data: { root: null, gen: 4, pendingKnown: true },
};
const HAS_ROOT: Outcome<BootState> = {
  ok: true,
  data: { root: "D:\\笔记", gen: 4, pendingKnown: true },
};
const PICKED: Outcome<RootInfo | null> = { ok: true, data: { path: "D:\\笔记", gen: 4 } };
const CANCELLED: Outcome<RootInfo | null> = { ok: true, data: null };

type Reported = { title: string; code: number; message: string };

/** 假的后端：每次调用都返回固定的信封，可以中途换掉。 */
function createStore(options: {
  bootState?: Outcome<BootState>;
  pickRoot?: Outcome<RootInfo | null>;
  reported?: Reported[];
} = {}) {
  return createBootStore({
    bootState: async () => options.bootState ?? NO_ROOT,
    pickRoot: async () => options.pickRoot ?? PICKED,
    retryPendingRoot: async () => ({ ok: true, data: null }),
    reportFailure: (title, failure) => {
      options.reported?.push({ title, code: failure.code, message: failure.message });
    },
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason?: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** 可控请求队列：每个后端调用挂起，由测试显式 resolve，不靠固定等待。 */
function callQueue<T>() {
  const calls: Deferred<T>[] = [];
  let wake: (() => void) | null = null;
  return {
    push(): Promise<T> {
      const call = deferred<T>();
      calls.push(call);
      wake?.();
      return call.promise;
    },
    async waitFor(count: number): Promise<void> {
      while (calls.length < count) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      wake = null;
    },
    resolve(index: number, value: T): void {
      const call = calls[index];
      assert.ok(call, `missing call ${index}`);
      call.resolve(value);
    },
    reject(index: number, reason?: unknown): void {
      const call = calls[index];
      assert.ok(call, `missing call ${index}`);
      call.reject(reason);
    },
    count(): number {
      return calls.length;
    },
  };
}

function readyOutcome(
  pending: string[],
  root = "D:\\笔记",
  gen = 4,
): Outcome<BootState> {
  return { ok: true, data: { root, gen, pending, pendingKnown: true } };
}

function controlled(options: {
  pickRoot?: () => Promise<Outcome<RootInfo | null>>;
} = {}) {
  const bootStates = callQueue<Outcome<BootState>>();
  const retryOutcomes = callQueue<Outcome<unknown>>();
  const retried: string[] = [];
  const reported: Reported[] = [];
  const store = createBootStore({
    bootState: () => bootStates.push(),
    pickRoot: options.pickRoot ?? (async () => PICKED),
    retryPendingRoot: (path) => {
      retried.push(path);
      return retryOutcomes.push();
    },
    reportFailure: (title, failure) => {
      reported.push({ title, code: failure.code, message: failure.message });
    },
  });
  return { store, bootStates, retryOutcomes, retried, reported };
}

async function loadInitial(
  harness: ReturnType<typeof controlled>,
  state: Outcome<BootState>,
): Promise<void> {
  const index = harness.bootStates.count();
  const loading = harness.store.load();
  await harness.bootStates.waitFor(index + 1);
  harness.bootStates.resolve(index, state);
  await loading;
}

test("没有库根：进首启选夹，没有错误", async () => {
  const store = createStore({ bootState: NO_ROOT });
  assert.deepEqual(store.get(), { status: "loading" });

  await store.load();

  assert.deepEqual(store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("已有库根：直接进库", async () => {
  const store = createStore({ bootState: HAS_ROOT });

  await store.load();

  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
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

  assert.deepEqual(store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("选夹失败：停在首启页，失败走统一出口不内嵌", async () => {
  const reported: Reported[] = [];
  const store = createStore({
    pickRoot: { ok: false, code: 2003, message: "这个文件夹读不了" },
    reported,
  });
  await store.load();

  await store.pick();

  assert.deepEqual(store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(reported, [
    { title: "没能打开项目", code: 2003, message: "这个文件夹读不了" },
  ]);
});

test("选夹成功：进库", async () => {
  const store = createStore({ pickRoot: PICKED });
  await store.load();

  await store.pick();

  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("失败页点重试：先回启动中，再按新的结果走", async () => {
  let outcome: Outcome<BootState> = { ok: false, code: 2002, message: "读不到配置" };
  const store = createBootStore({
    bootState: async () => outcome,
    pickRoot: async () => PICKED,
    retryPendingRoot: async () => ({ ok: true, data: null }),
    reportFailure: () => {},
  });
  const seen: string[] = [];
  store.subscribe(() => {
    seen.push(store.get().status);
  });

  await store.load();
  outcome = HAS_ROOT;
  await store.retry();

  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(seen, ["failed", "loading", "ready"]);
});

test("启动回滚信号只消费一次，没有恢复动作不提示", async () => {
  const store = createStore({
    bootState: {
      ok: true,
      data: {
        root: "D:\\笔记",
        gen: 4,
        recovered: true,
        pending: ["D:\\故障库"],
        pendingKnown: true,
      },
    },
  });

  await store.load();
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    recovered: true,
    pending: ["D:\\故障库"],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(store.takeRecovered(), true);
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库"],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(store.takeRecovered(), false);

  const quiet = createStore({ bootState: HAS_ROOT });
  await quiet.load();
  assert.equal(quiet.takeRecovered(), false);
});

test("选夹成功返回的恢复信号也进入 ready 并只提示一次", async () => {
  const store = createStore({
    pickRoot: { ok: true, data: { path: "D:\\笔记", gen: 4, recovered: true } },
  });
  await store.load();
  assert.deepEqual(store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });

  await store.pick();
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    recovered: true,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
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

  store.setRoot("D:\\新库", 8, true);
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 8,
    recovered: true,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(store.takeRecovered(), true);
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 8,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });

  store.setRoot("D:\\另一个库", 9);
  assert.deepEqual(store.get(), {
    status: "ready",
    root: "D:\\另一个库",
    gen: 9,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("解除绑定后回到首启选夹页，不带旧路径或错误", async () => {
  const store = createStore({ bootState: HAS_ROOT });
  await store.load();

  store.clearRoot();

  assert.deepEqual(store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(store.takeRecovered(), false);
});

test("启动恢复失败且被拦下：进入选夹页并通过 2008 阻塞提示，不当作普通首启也不提示成功", async () => {
  const reported: Reported[] = [];
  const store = createStore({
    bootState: {
      ok: true,
      data: { root: null, gen: 4, pending: ["D:\\故障库"], pendingKnown: true },
    },
    reported,
  });

  await store.load();

  assert.deepEqual(store.get(), {
    status: "picking",
    pending: ["D:\\故障库"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(reported, [
    { title: "待恢复的库根", code: 2008, message: messageOf(2008) },
  ]);
  assert.equal(store.takeRecovered(), false);
});

test("pendingKnown:false 表示待恢复列表未知，不等同可信空列表或普通首启", async () => {
  const unknownReported: Reported[] = [];
  const emptyReported: Reported[] = [];
  const unknown = createStore({
    bootState: { ok: true, data: { root: null, gen: 4, pendingKnown: false } },
    reported: unknownReported,
  });
  const empty = createStore({
    bootState: { ok: true, data: { root: null, gen: 4, pending: [], pendingKnown: true } },
    reported: emptyReported,
  });

  await Promise.all([unknown.load(), empty.load()]);

  assert.deepEqual(unknown.get(), {
    status: "picking",
    pending: [],
    pendingKnown: false,
    retrying: [],
  });
  assert.deepEqual(empty.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.notDeepEqual(unknown.get(), empty.get());
  assert.deepEqual(unknownReported, [
    { title: "待恢复的库根", code: 2008, message: messageOf(2008) },
  ]);
  assert.deepEqual(emptyReported, []);

  // 缺省标记同样按未知处理，不把没有可信依据的省略当成空列表。
  const legacyReported: Reported[] = [];
  const legacy = createStore({
    bootState: { ok: true, data: { root: null, gen: 4 } },
    reported: legacyReported,
  });
  await legacy.load();
  assert.deepEqual(legacy.get(), {
    status: "picking",
    pending: [],
    pendingKnown: false,
    retrying: [],
  });
  assert.equal(legacyReported.length, 1);
  assert.equal(legacyReported[0]?.code, 2008);

  // 已进库时同样保留未知标记，不伪造可信空列表。
  const readyUnknownReported: Reported[] = [];
  const readyUnknown = createStore({
    bootState: { ok: true, data: { root: "D:\\笔记", gen: 4, pendingKnown: false } },
    reported: readyUnknownReported,
  });
  await readyUnknown.load();
  assert.deepEqual(readyUnknown.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: false,
    retrying: [],
  });
  assert.deepEqual(readyUnknownReported, [
    { title: "待恢复的库根", code: 2008, message: messageOf(2008) },
  ]);
});

test("重试只接受当前可信列表中的已登记路径", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));
  await h.store.retryPending("D:\\未登记");
  assert.deepEqual(h.retried, []);

  const unknown = controlled();
  await loadInitial(unknown, {
    ok: true,
    data: {
      root: "D:\\笔记",
      gen: 4,
      pending: ["D:\\故障库A"],
      pendingKnown: false,
    },
  });
  await unknown.store.retryPending("D:\\故障库A");
  assert.deepEqual(unknown.retried, []);
});

test("重试同路径在途只发一次请求，不改根/代际并通知订阅者", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));
  const seen: BootView[] = [];
  h.store.subscribe(() => seen.push(h.store.get()));

  const first = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  assert.deepEqual(h.retried, ["D:\\故障库A"]);
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: ["D:\\故障库A"],
  });

  const second = h.store.retryPending("D:\\故障库A");
  assert.equal(second, first);
  assert.deepEqual(h.retried, ["D:\\故障库A"]);
  assert.equal(h.retryOutcomes.count(), 1);

  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome([]));
  await Promise.all([first, second]);

  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(seen.some((item) => item.status === "loading"), false);
  assert.equal(
    seen.some(
      (item) => item.status === "ready" && item.retrying.includes("D:\\故障库A"),
    ),
    true,
  );
  assert.deepEqual(seen.at(-1), h.store.get());
});

test("重试成功只按刷新后的 BootState 移除，不按结果自行 splice", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const first = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: { removed: "D:\\故障库A" } });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  await first;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });

  const second = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(2);
  h.retryOutcomes.resolve(1, { ok: true, data: null });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库B"]));
  await second;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
});

test("重试失败走统一失败出口，保留入口且后端确认移除后清理", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const first = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: false, code: 2008, message: messageOf(2008) });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  await first;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "没能恢复这个库根", code: 2008, message: messageOf(2008) },
  ]);

  const second = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(2);
  h.retryOutcomes.resolve(1, { ok: true, data: null });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库B"]));
  await second;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(h.reported.length, 1);
});

test("重试返回失败但刷新清单已移除该路径时按后端确认清理", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const run = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: false, code: 0, message: messageOf(undefined) });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库B"]));
  await run;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, []);
});

test("重试后刷新 BootState 失败保留旧 pending 与当前视图并通过统一出口提示", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  const seen: string[] = [];
  h.store.subscribe(() => seen.push(h.store.get().status));

  const run = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, { ok: false, code: 2003, message: messageOf(2003) });
  await run;

  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "没能刷新待恢复列表", code: 2003, message: messageOf(2003) },
  ]);
  assert.equal(seen.includes("loading"), false);
  assert.equal(seen.every((status) => status === "ready"), true);
});

test("没有活动库时同样重试待恢复项并通过统一出口提示", async () => {
  const h = controlled();
  await loadInitial(h, {
    ok: true,
    data: { root: null, gen: 4, pending: ["D:\\故障库A"], pendingKnown: true },
  });
  assert.deepEqual(h.store.get(), {
    status: "picking",
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "待恢复的库根", code: 2008, message: messageOf(2008) },
  ]);

  const run = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, {
    ok: true,
    data: { root: null, gen: 4, pending: [], pendingKnown: true },
  });
  await run;

  assert.deepEqual(h.store.get(), {
    status: "picking",
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(h.reported.length, 1);
});

test("重试刷新与更晚的 load 交错时保留更新的 BootState 状态", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const retryRun = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);

  const loading = h.store.load();
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库A", "D:\\故障库B"], "D:\\新库", 9));
  await loading;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: ["D:\\故障库A"],
  });

  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await retryRun;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
});

test("重试期间换根或解绑，旧刷新结果不能覆盖新的根/代际或首启界面", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const retryRun = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);

  h.store.setRoot("D:\\新库", 9);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await retryRun;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });

  const second = controlled();
  await loadInitial(second, readyOutcome(["D:\\故障库A"]));
  const secondRun = second.store.retryPending("D:\\故障库A");
  await second.retryOutcomes.waitFor(1);
  second.retryOutcomes.resolve(0, { ok: true, data: null });
  await second.bootStates.waitFor(2);
  second.store.clearRoot();
  second.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await secondRun;
  assert.deepEqual(second.store.get(), {
    status: "picking",
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("重试期间换库成功，旧刷新不能抢回旧根", async () => {
  const pickCall = callQueue<Outcome<RootInfo | null>>();
  const h = controlled({
    pickRoot: () => pickCall.push(),
  });
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const retryRun = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(2);

  const picking = h.store.pick();
  await pickCall.waitFor(1);
  pickCall.resolve(0, { ok: true, data: { path: "D:\\新库", gen: 9 } });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库A"], "D:\\新库", 9));
  await picking;

  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await retryRun;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("并发重试失败各自通过统一出口提示，移除路径后不再保留错误", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const runA = h.store.retryPending("D:\\故障库A");
  const runB = h.store.retryPending("D:\\故障库B");
  await h.retryOutcomes.waitFor(2);
  assert.deepEqual(h.retried, ["D:\\故障库A", "D:\\故障库B"]);
  const started = h.store.get();
  assert.equal(started.status, "ready");
  if (started.status === "ready") {
    assert.deepEqual(started.retrying, ["D:\\故障库A", "D:\\故障库B"]);
  }

  h.retryOutcomes.resolve(0, { ok: false, code: 2008, message: messageOf(2008) });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  await runA;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: ["D:\\故障库B"],
  });
  assert.deepEqual(h.reported, [
    { title: "没能恢复这个库根", code: 2008, message: messageOf(2008) },
  ]);

  h.retryOutcomes.resolve(1, { ok: true, data: null });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库A"]));
  await runB;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("pick 成功后按刷新结果同步待恢复列表：揭示新增项且不改 pick 根/代际", async () => {
  const h = controlled();
  await loadInitial(h, {
    ok: true,
    data: { root: null, gen: 4, pendingKnown: false },
  });
  assert.equal(h.store.get().status, "picking");

  const picking = h.store.pick();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, {
    ok: true,
    data: {
      root: "D:\\服务端根",
      gen: 99,
      pending: ["D:\\故障库A"],
      pendingKnown: true,
    },
  });
  await picking;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("pick 成功后按刷新结果移除已恢复项", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const picking = h.store.pick();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome([]));
  await picking;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("pick 失败后刷新待恢复列表：失败通过统一出口提示并同步新增 pending", async () => {
  const pickCall = callQueue<Outcome<RootInfo | null>>();
  const h = controlled({ pickRoot: () => pickCall.push() });
  await loadInitial(h, NO_ROOT);

  const picking = h.store.pick();
  await pickCall.waitFor(1);
  pickCall.resolve(0, { ok: false, code: 4003, message: messageOf(4003) });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, {
    ok: true,
    data: { root: null, gen: 5, pending: ["D:\\故障库A"], pendingKnown: true },
  });
  await picking;
  assert.deepEqual(h.store.get(), {
    status: "picking",
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "没能打开项目", code: 4003, message: messageOf(4003) },
    { title: "待恢复的库根", code: 2008, message: messageOf(2008) },
  ]);
});

test("pick 取消不触发待恢复刷新并保留旧 pending", async () => {
  const pickCall = callQueue<Outcome<RootInfo | null>>();
  const h = controlled({ pickRoot: () => pickCall.push() });
  await loadInitial(h, {
    ok: true,
    data: { root: null, gen: 4, pending: ["D:\\故障库A"], pendingKnown: true },
  });

  const picking = h.store.pick();
  await pickCall.waitFor(1);
  pickCall.resolve(0, CANCELLED);
  await picking;
  assert.equal(h.bootStates.count(), 1);
  assert.deepEqual(h.store.get(), {
    status: "picking",
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("refreshPending 失败保留旧 pending 与当前视图并通过统一出口提示，成功刷新后更新列表", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const failed = h.store.refreshPending();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, { ok: false, code: 2003, message: messageOf(2003) });
  await failed;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "没能刷新待恢复列表", code: 2003, message: messageOf(2003) },
  ]);

  const refreshed = h.store.refreshPending();
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库B"], "D:\\其他根", 99));
  await refreshed;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });

  const rejected = controlled();
  await loadInitial(rejected, readyOutcome(["D:\\故障库A"]));
  const throwing = rejected.store.refreshPending();
  await rejected.bootStates.waitFor(2);
  rejected.bootStates.reject(1, new Error("EPERM 系统错误原文"));
  await throwing;
  assert.deepEqual(rejected.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(rejected.reported, [
    { title: "没能刷新待恢复列表", code: 0, message: messageOf(undefined) },
  ]);
});

test("refreshPending 遇到 pendingKnown=false 不清空旧待恢复列表", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, {
    ok: true,
    data: { root: "D:\\笔记", gen: 4, pendingKnown: false },
  });
  await refreshing;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: false,
    retrying: [],
  });
});

test("refreshPending 成功刷新时按后端清单清理列表与失败提示", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));

  const retryRun = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  h.retryOutcomes.resolve(0, { ok: false, code: 2008, message: messageOf(2008) });
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  await retryRun;
  assert.deepEqual(h.reported, [
    { title: "没能恢复这个库根", code: 2008, message: messageOf(2008) },
  ]);

  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库B"]));
  await refreshing;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
  assert.equal(h.reported.length, 1);
});

test("refreshPending 成功刷新确认路径移除时清理 retrying", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const retryRun = h.store.retryPending("D:\\故障库A");
  await h.retryOutcomes.waitFor(1);
  const started = h.store.get();
  assert.equal(started.status, "ready");
  if (started.status === "ready") {
    assert.deepEqual(started.retrying, ["D:\\故障库A"]);
  }

  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, readyOutcome([]));
  await refreshing;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });

  h.retryOutcomes.resolve(0, { ok: true, data: null });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome([]));
  await retryRun;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: [],
    pendingKnown: true,
    retrying: [],
  });
});

test("refreshPending 与更晚的 load 交错时保留更新的 BootState 状态", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(2);
  const loading = h.store.load();
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库C"], "D:\\新库", 9));
  await loading;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库C"],
    pendingKnown: true,
    retrying: [],
  });

  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await refreshing;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库C"],
    pendingKnown: true,
    retrying: [],
  });
});

test("refreshPending 与换根或解绑交错时旧刷新结果不覆盖新根或首启界面", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));
  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(2);
  h.store.setRoot("D:\\新库", 9);
  h.bootStates.resolve(1, readyOutcome(["D:\\故障库B"], "D:\\笔记", 4));
  await refreshing;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });

  const second = controlled();
  await loadInitial(second, readyOutcome(["D:\\故障库A"]));
  const secondRefresh = second.store.refreshPending();
  await second.bootStates.waitFor(2);
  second.store.clearRoot();
  second.bootStates.resolve(1, readyOutcome([], "D:\\笔记", 4));
  await secondRefresh;
  assert.deepEqual(second.store.get(), {
    status: "picking",
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});

test("refreshPending 与 pick 交错时旧刷新结果不覆盖新的 pick 结果", async () => {
  const pickCall = callQueue<Outcome<RootInfo | null>>();
  const h = controlled({ pickRoot: () => pickCall.push() });
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const refreshing = h.store.refreshPending();
  await h.bootStates.waitFor(2);

  const picking = h.store.pick();
  await pickCall.waitFor(1);
  pickCall.resolve(0, { ok: true, data: { path: "D:\\新库", gen: 9 } });
  await h.bootStates.waitFor(3);
  h.bootStates.resolve(2, readyOutcome(["D:\\故障库B"]));

  h.bootStates.resolve(1, readyOutcome(["D:\\故障库A"], "D:\\笔记", 4));
  await refreshing;
  await picking;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
});

test("refreshPending 失败一律走统一出口，setRoot/clearRoot/load 不残留旧错误字段", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));
  async function failRefresh(): Promise<void> {
    const index = h.bootStates.count();
    const run = h.store.refreshPending();
    await h.bootStates.waitFor(index + 1);
    h.bootStates.resolve(index, { ok: false, code: 2003, message: messageOf(2003) });
    await run;
  }

  await failRefresh();
  assert.deepEqual(h.reported, [
    { title: "没能刷新待恢复列表", code: 2003, message: messageOf(2003) },
  ]);
  h.store.setRoot("D:\\新库", 9);
  assert.equal(h.store.get().status, "ready");

  await failRefresh();
  assert.equal(h.reported.length, 2);
  h.store.clearRoot();
  assert.equal(h.store.get().status, "picking");
  assert.deepEqual(h.reported[2], {
    title: "待恢复的库根",
    code: 2008,
    message: messageOf(2008),
  });

  await failRefresh();
  const loadIndex = h.bootStates.count();
  const loading = h.store.load();
  await h.bootStates.waitFor(loadIndex + 1);
  h.bootStates.resolve(loadIndex, readyOutcome(["D:\\故障库A", "D:\\故障库B"]));
  await loading;
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A", "D:\\故障库B"],
    pendingKnown: true,
    retrying: [],
  });
});

test("已有视图时 load 失败保留当前视图并通过统一出口提示", async () => {
  const h = controlled();
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const loading = h.store.load();
  await h.bootStates.waitFor(2);
  h.bootStates.resolve(1, { ok: false, code: 2003, message: messageOf(2003) });
  await loading;

  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\笔记",
    gen: 4,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
  assert.deepEqual(h.reported, [
    { title: "没能读取启动状态", code: 2003, message: messageOf(2003) },
  ]);
});

test("pick 后刷新失败通过统一出口提示，不残留旧状态", async () => {
  const pickCall = callQueue<Outcome<RootInfo | null>>();
  const h = controlled({ pickRoot: () => pickCall.push() });
  await loadInitial(h, readyOutcome(["D:\\故障库A"]));

  const failIndex = h.bootStates.count();
  const failRun = h.store.refreshPending();
  await h.bootStates.waitFor(failIndex + 1);
  h.bootStates.resolve(failIndex, { ok: false, code: 2003, message: messageOf(2003) });
  await failRun;
  assert.deepEqual(h.reported, [
    { title: "没能刷新待恢复列表", code: 2003, message: messageOf(2003) },
  ]);

  const seen: BootView[] = [];
  h.store.subscribe(() => seen.push(h.store.get()));
  const pickRefreshIndex = h.bootStates.count();
  const picking = h.store.pick();
  await pickCall.waitFor(1);
  pickCall.resolve(0, { ok: true, data: { path: "D:\\新库", gen: 9 } });
  await h.bootStates.waitFor(pickRefreshIndex + 1);
  h.bootStates.resolve(pickRefreshIndex, {
    ok: false,
    code: 2002,
    message: messageOf(2002),
  });
  await picking;

  assert.notEqual(
    seen.find((item) => item.status === "ready" && item.root === "D:\\新库"),
    undefined,
  );
  assert.deepEqual(h.reported[1], {
    title: "没能刷新待恢复列表",
    code: 2002,
    message: messageOf(2002),
  });
  assert.deepEqual(h.store.get(), {
    status: "ready",
    root: "D:\\新库",
    gen: 9,
    pending: ["D:\\故障库A"],
    pendingKnown: true,
    retrying: [],
  });
});
