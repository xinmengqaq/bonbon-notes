import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import { DEFAULT_EDITOR_WIDTH, MIN_EDITOR_WIDTH } from "../../shared/editorWidth.ts";
import { createEditorWidthStore } from "./editorWidth.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const ok = (width: number): Outcome<number> => ({ ok: true, data: width });
const failed: Outcome<number> = { ok: false, code: 2002, message: "写不进去" };

test("load 应用合法宽度；失败或非法值保留默认且不提示", async () => {
  const store = createEditorWidthStore({
    getEditorWidth: async () => ok(1200),
    updateEditorWidth: async (width) => ok(width),
  });
  assert.equal(store.get(), DEFAULT_EDITOR_WIDTH);
  await store.load();
  assert.equal(store.get(), 1200);

  const failing = createEditorWidthStore({
    getEditorWidth: async () => failed,
    updateEditorWidth: async (width) => ok(width),
  });
  await failing.load();
  assert.equal(failing.get(), DEFAULT_EDITOR_WIDTH);

  const invalid = createEditorWidthStore({
    getEditorWidth: async () => ok(10),
    updateEditorWidth: async (width) => ok(width),
  });
  await invalid.load();
  assert.equal(invalid.get(), DEFAULT_EDITOR_WIDTH);
});

test("selectWidth 立即生效、串行只写最新值", async () => {
  const gate = deferred<Outcome<number>>();
  const calls: number[] = [];
  const store = createEditorWidthStore({
    getEditorWidth: async () => ok(DEFAULT_EDITOR_WIDTH),
    updateEditorWidth: (width) => {
      calls.push(width);
      return calls.length === 1 ? gate.promise : Promise.resolve(ok(width));
    },
  });
  const first = store.selectWidth(900);
  assert.equal(store.get(), 900);
  const second = store.selectWidth(1100);
  assert.equal(store.get(), 1100);
  assert.deepEqual(calls, [900]);
  gate.resolve(ok(900));
  await Promise.all([first, second]);
  assert.deepEqual(calls, [900, 1100]);
  assert.equal(store.get(), 1100);
});

test("写失败回滚到最后确认值并通知，迟到 load 不覆盖新选择", async () => {
  const errors: number[] = [];
  const store = createEditorWidthStore({
    getEditorWidth: async () => ok(1400),
    updateEditorWidth: async () => failed,
    onError: (failure) => errors.push(failure.code),
  });
  await store.selectWidth(1000);
  assert.equal(store.get(), DEFAULT_EDITOR_WIDTH);
  assert.deepEqual(errors, [2002]);
  await store.selectWidth(MIN_EDITOR_WIDTH);
  assert.equal(store.get(), DEFAULT_EDITOR_WIDTH);
  assert.deepEqual(errors, [2002, 2002]);

  const loadGate = deferred<Outcome<number>>();
  const racing = createEditorWidthStore({
    getEditorWidth: () => loadGate.promise,
    updateEditorWidth: async (width) => ok(width),
  });
  const loading = racing.load();
  await racing.selectWidth(1000);
  loadGate.resolve(ok(1400));
  await loading;
  assert.equal(racing.get(), 1000);
});
