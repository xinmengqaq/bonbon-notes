import assert from "node:assert/strict";
import { test } from "node:test";
import { call } from "./call.ts";
import { directoryMessageOf } from "./errors.ts";

test("ok 的信封取出 data", async () => {
  const outcome = await call({ ok: true, data: { path: "D:/notes" } });
  assert.deepEqual(outcome, { ok: true, data: { path: "D:/notes" } });
});

test("取消：ok 但信封里没有 data 字段，归一成 null，不算失败", async () => {
  const outcome = await call<null>({ ok: true });
  assert.deepEqual(outcome, { ok: true, data: null });
});

test("成功时 data 是什么就是什么：空数组不会被当成「没有」", async () => {
  const outcome = await call<string[]>({ ok: true, data: [] });
  assert.deepEqual(outcome, { ok: true, data: [] });
});

test("ok:false 变成带提示文字的失败，码原样带过去", async () => {
  const outcome = await call({ ok: false, code: 4003, op: "PickRoot" });
  assert.deepEqual(outcome, { ok: false, code: 4003, message: "这个文件夹不能写入，换一个试试" });
});

test("未知码有兜底提示，不弹数字", async () => {
  const outcome = await call({ ok: false, code: 4242 });
  assert.equal(outcome.ok, false);
  assert.equal(outcome.code, 4242);
  assert.equal(outcome.ok ? "" : outcome.message, "出了点问题，请稍后再试");
});

test("桥自己出错（请求被拒绝）也算失败，码是 0", async () => {
  const outcome = await call(Promise.reject(new Error("bridge is gone")));
  assert.deepEqual(outcome, { ok: false, code: 0, message: "出了点问题，请稍后再试" });
});

test("可选文案解析器拿到 detail；默认调用方仍用保存文案", async () => {
  const envelope = { ok: false, code: 2008, detail: "工作/一.md\n学习/二.md" };

  const byDefault = await call(envelope);
  assert.deepEqual(byDefault, {
    ok: false,
    code: 2008,
    message: "这次操作没完成，也没法恢复到原来的状态，请检查磁盘后重启",
  });

  const directory = await call(envelope, directoryMessageOf);
  assert.equal(directory.ok, false);
  assert.match(directory.ok ? "" : directory.message, /工作\/一\.md/);
  assert.match(directory.ok ? "" : directory.message, /学习\/二\.md/);
});
