import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { Settings } from "../../shared/types.ts";
import { createThemeStore, isTheme } from "./theme.ts";
import type { Theme } from "./theme.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (theme: string): Outcome<Settings> => ({ ok: true, data: { theme } });
const failed: Outcome<Settings> = { ok: false, code: 5001, message: "写不进去" };

test("isTheme 只认 default 与 blossom", () => {
  assert.equal(isTheme("default"), true);
  assert.equal(isTheme("blossom"), true);
  assert.equal(isTheme("dark"), false);
  assert.equal(isTheme(null), false);
  assert.equal(isTheme("Default"), false);
});

test("load 应用已保存主题；缺失/失败保留默认且不报错", async () => {
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: async () => ok("blossom"),
    updateSettings: async () => ok("default"),
    apply: (theme) => applied.push(theme),
  });

  await store.load();
  assert.deepEqual(applied, ["blossom"]);
  assert.deepEqual(store.get(), { theme: "blossom", error: null });

  const fallbackApplied: Theme[] = [];
  const failing = createThemeStore({
    getSettings: async () => ({ ok: false, code: 0, message: "读不到" }),
    updateSettings: async () => ok("default"),
    apply: (theme) => fallbackApplied.push(theme),
  });
  await failing.load();
  assert.deepEqual(fallbackApplied, []);
  assert.deepEqual(failing.get(), { theme: "default", error: null });
});

test("select 立即应用并写盘；成功后状态保持新主题", async () => {
  const gate = deferred<Outcome<Settings>>();
  const calls: string[] = [];
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: async () => ok("default"),
    updateSettings: (theme) => {
      calls.push(theme);
      return gate.promise;
    },
    apply: (theme) => applied.push(theme),
  });

  const pending = store.select("blossom");
  assert.deepEqual(applied, ["blossom"]);
  assert.deepEqual(store.get(), { theme: "blossom", error: null });
  assert.deepEqual(calls, ["blossom"]);

  gate.resolve(ok("blossom"));
  await pending;
  assert.deepEqual(store.get(), { theme: "blossom", error: null });
  assert.deepEqual(applied, ["blossom"]);
});

test("写失败回滚到最后确认落盘的主题并给出内联错误", async () => {
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: async () => ok("default"),
    updateSettings: async () => failed,
    apply: (theme) => applied.push(theme),
  });

  await store.select("blossom");

  assert.deepEqual(applied, ["blossom", "default"]);
  assert.deepEqual(store.get(), { theme: "default", error: "写不进去" });
});

test("快速连点：写入串行化，失败的旧请求不覆盖最新选择", async () => {
  const gates: ReturnType<typeof deferred<Outcome<Settings>>>[] = [];
  const calls: string[] = [];
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: async () => ok("default"),
    updateSettings: (theme) => {
      calls.push(theme);
      const gate = deferred<Outcome<Settings>>();
      gates.push(gate);
      return gate.promise;
    },
    apply: (theme) => applied.push(theme),
  });

  const first = store.select("blossom");
  const second = store.select("default");
  assert.deepEqual(calls, ["blossom"]);
  assert.deepEqual(applied, ["blossom", "default"]);

  // 第一次成功把后端留在 blossom，接着自动把最新的 default 写下去。
  gates[0]!.resolve(ok("blossom"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["blossom", "default"]);
  gates[1]!.resolve(ok("default"));
  await Promise.all([first, second]);

  assert.deepEqual(store.get(), { theme: "default", error: null });
  assert.deepEqual(applied, ["blossom", "default"]);
});

test("快速连点后最新一次写失败：回滚到后端已确认的旧值", async () => {
  const gates: ReturnType<typeof deferred<Outcome<Settings>>>[] = [];
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: async () => ok("default"),
    updateSettings: () => {
      const gate = deferred<Outcome<Settings>>();
      gates.push(gate);
      return gate.promise;
    },
    apply: (theme) => applied.push(theme),
  });

  const first = store.select("blossom");
  const second = store.select("default");
  gates[0]!.resolve(ok("blossom"));
  await new Promise((resolve) => setImmediate(resolve));
  gates[1]!.resolve(failed);
  await Promise.all([first, second]);

  assert.deepEqual(store.get(), { theme: "blossom", error: "写不进去" });
  assert.deepEqual(applied, ["blossom", "default", "blossom"]);
});

test("选同一主题不重复发请求；load 迟到不覆盖用户已经点的新选择", async () => {
  const settingsGate = deferred<Outcome<Settings>>();
  const updates: string[] = [];
  const applied: Theme[] = [];
  const store = createThemeStore({
    getSettings: () => settingsGate.promise,
    updateSettings: async (theme) => {
      updates.push(theme);
      return ok(theme);
    },
    apply: (theme) => applied.push(theme),
  });

  const loading = store.load();
  store.select("blossom");
  await new Promise((resolve) => setImmediate(resolve));
  settingsGate.resolve(ok("default"));
  await loading;

  assert.deepEqual(store.get(), { theme: "blossom", error: null });
  assert.deepEqual(applied, ["blossom"]);

  await store.select("blossom");
  assert.deepEqual(updates, ["blossom"]);
});
