import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { Settings } from "../../shared/types.ts";
import {
  createAppearanceStore,
  isCodeBlockMode,
  isTheme,
} from "./appearance.ts";
import type { CodeBlockMode, Theme } from "./appearance.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (theme: string, codeBlock: string): Outcome<Settings> => ({
  ok: true,
  data: { theme, codeBlock },
});
const failed: Outcome<Settings> = { ok: false, code: 5001, message: "写不进去" };

test("isTheme / isCodeBlockMode 只认各自允许值", () => {
  assert.equal(isTheme("default"), true);
  assert.equal(isTheme("blossom"), true);
  assert.equal(isTheme("dark"), false);
  assert.equal(isTheme(null), false);
  assert.equal(isTheme("Default"), false);

  assert.equal(isCodeBlockMode("compact"), true);
  assert.equal(isCodeBlockMode("full"), true);
  assert.equal(isCodeBlockMode("collapsed"), false);
  assert.equal(isCodeBlockMode(undefined), false);
});

test("load 同时应用主题与代码块偏好；缺失字段/失败保留默认且不报错", async () => {
  const appliedThemes: Theme[] = [];
  const appliedCodeBlocks: CodeBlockMode[] = [];
  const store = createAppearanceStore({
    getSettings: async () => ok("blossom", "full"),
    updateSettings: async () => ok("blossom", "full"),
    applyTheme: (theme) => appliedThemes.push(theme),
    applyCodeBlock: (mode) => appliedCodeBlocks.push(mode),
  });

  await store.load();
  assert.deepEqual(appliedThemes, ["blossom"]);
  assert.deepEqual(appliedCodeBlocks, ["full"]);
  assert.deepEqual(store.get(), { theme: "blossom", codeBlock: "full", error: null });

  const fallbackThemes: Theme[] = [];
  const fallbackCodeBlocks: CodeBlockMode[] = [];
  const failing = createAppearanceStore({
    getSettings: async () => ({ ok: false, code: 0, message: "读不到" }),
    updateSettings: async () => ok("default", "compact"),
    applyTheme: (theme) => fallbackThemes.push(theme),
    applyCodeBlock: (mode) => fallbackCodeBlocks.push(mode),
  });
  await failing.load();
  assert.deepEqual(fallbackThemes, []);
  assert.deepEqual(fallbackCodeBlocks, []);
  assert.deepEqual(failing.get(), { theme: "default", codeBlock: "compact", error: null });

  const partial = createAppearanceStore({
    getSettings: async () => ({ ok: true, data: { theme: "blossom" } as Settings }),
    updateSettings: async () => ok("blossom", "compact"),
    applyTheme: () => {},
    applyCodeBlock: () => {},
  });
  await partial.load();
  assert.deepEqual(partial.get(), { theme: "blossom", codeBlock: "compact", error: null });
});

test("selectCodeBlock 立即应用并连同主题写盘；写失败回滚两项并给出内联错误", async () => {
  const gate = deferred<Outcome<Settings>>();
  const calls: [string, string][] = [];
  const appliedThemes: Theme[] = [];
  const appliedCodeBlocks: CodeBlockMode[] = [];
  const store = createAppearanceStore({
    getSettings: async () => ok("blossom", "compact"),
    updateSettings: (theme, codeBlock) => {
      calls.push([theme, codeBlock]);
      return gate.promise;
    },
    applyTheme: (theme) => appliedThemes.push(theme),
    applyCodeBlock: (mode) => appliedCodeBlocks.push(mode),
  });
  await store.load();

  const pending = store.selectCodeBlock("full");
  assert.deepEqual(appliedCodeBlocks, ["compact", "full"]);
  assert.deepEqual(store.get(), { theme: "blossom", codeBlock: "full", error: null });
  assert.deepEqual(calls, [["blossom", "full"]]);

  gate.resolve(ok("blossom", "full"));
  await pending;
  assert.deepEqual(store.get(), { theme: "blossom", codeBlock: "full", error: null });
  assert.deepEqual(appliedCodeBlocks, ["compact", "full"]);

  const failingThemes: Theme[] = [];
  const failingCodeBlocks: CodeBlockMode[] = [];
  const failing = createAppearanceStore({
    getSettings: async () => ok("blossom", "full"),
    updateSettings: async () => failed,
    applyTheme: (theme) => failingThemes.push(theme),
    applyCodeBlock: (mode) => failingCodeBlocks.push(mode),
  });
  await failing.load();
  failingThemes.length = 0;
  failingCodeBlocks.length = 0;

  await failing.selectCodeBlock("compact");
  assert.deepEqual(failingThemes, ["blossom"]);
  assert.deepEqual(failingCodeBlocks, ["compact", "full"]);
  assert.deepEqual(failing.get(), {
    theme: "blossom",
    codeBlock: "full",
    error: "写不进去",
  });
});

test("快速连点：写入串行化，失败的旧请求不覆盖最新选择", async () => {
  const gates: ReturnType<typeof deferred<Outcome<Settings>>>[] = [];
  const calls: [string, string][] = [];
  const appliedThemes: Theme[] = [];
  const appliedCodeBlocks: CodeBlockMode[] = [];
  const store = createAppearanceStore({
    getSettings: async () => ok("default", "compact"),
    updateSettings: (theme, codeBlock) => {
      calls.push([theme, codeBlock]);
      const gate = deferred<Outcome<Settings>>();
      gates.push(gate);
      return gate.promise;
    },
    applyTheme: (theme) => appliedThemes.push(theme),
    applyCodeBlock: (mode) => appliedCodeBlocks.push(mode),
  });

  const first = store.selectTheme("blossom");
  const second = store.selectCodeBlock("full");
  assert.deepEqual(calls, [["blossom", "compact"]]);
  assert.deepEqual(appliedThemes, ["blossom"]);
  assert.deepEqual(appliedCodeBlocks, ["full"]);

  // 第一次成功把后端留在 blossom+compact，接着自动把最新的 blossom+full 写下去。
  gates[0]!.resolve(ok("blossom", "compact"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    ["blossom", "compact"],
    ["blossom", "full"],
  ]);
  gates[1]!.resolve(ok("blossom", "full"));
  await Promise.all([first, second]);
  assert.deepEqual(store.get(), { theme: "blossom", codeBlock: "full", error: null });

  const rollbackThemes: Theme[] = [];
  const rollbackCodeBlocks: CodeBlockMode[] = [];
  const rollbackGates: ReturnType<typeof deferred<Outcome<Settings>>>[] = [];
  const rollback = createAppearanceStore({
    getSettings: async () => ok("default", "compact"),
    updateSettings: () => {
      const gate = deferred<Outcome<Settings>>();
      rollbackGates.push(gate);
      return gate.promise;
    },
    applyTheme: (theme) => rollbackThemes.push(theme),
    applyCodeBlock: (mode) => rollbackCodeBlocks.push(mode),
  });
  await rollback.load();
  rollbackThemes.length = 0;
  rollbackCodeBlocks.length = 0;

  const third = rollback.selectTheme("blossom");
  const fourth = rollback.selectCodeBlock("full");
  rollbackGates[0]!.resolve(ok("blossom", "compact"));
  await new Promise((resolve) => setImmediate(resolve));
  rollbackGates[1]!.resolve(failed);
  await Promise.all([third, fourth]);

  assert.deepEqual(rollback.get(), {
    theme: "blossom",
    codeBlock: "compact",
    error: "写不进去",
  });
  assert.deepEqual(rollbackThemes, ["blossom", "blossom"]);
  assert.deepEqual(rollbackCodeBlocks, ["full", "compact"]);
});

test("选同一项不重复发请求；load 迟到不覆盖用户已经点的新选择", async () => {
  const settingsGate = deferred<Outcome<Settings>>();
  const updates: [string, string][] = [];
  const appliedThemes: Theme[] = [];
  const appliedCodeBlocks: CodeBlockMode[] = [];
  const store = createAppearanceStore({
    getSettings: () => settingsGate.promise,
    updateSettings: async (theme, codeBlock) => {
      updates.push([theme, codeBlock]);
      return ok(theme, codeBlock);
    },
    applyTheme: (theme) => appliedThemes.push(theme),
    applyCodeBlock: (mode) => appliedCodeBlocks.push(mode),
  });

  const loading = store.load();
  const pending = store.selectCodeBlock("full");
  await new Promise((resolve) => setImmediate(resolve));
  settingsGate.resolve(ok("blossom", "compact"));
  await loading;
  await pending;

  assert.deepEqual(store.get(), { theme: "default", codeBlock: "full", error: null });
  assert.deepEqual(appliedThemes, []);
  assert.deepEqual(appliedCodeBlocks, ["full"]);
  assert.deepEqual(updates, [["default", "full"]]);

  await store.selectCodeBlock("full");
  await store.selectTheme("default");
  assert.deepEqual(updates, [["default", "full"]]);
});
