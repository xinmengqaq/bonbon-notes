import assert from "node:assert/strict";
import { test } from "node:test";
import { saveButtonState } from "./saveButton.ts";

test("没有当前篇时保存按钮禁用并说明原因", () => {
  const state = saveButtonState(null);
  assert.equal(state.disabled, true);
  assert.equal(state.hint, "没有打开的笔记");
});

test("已保存 / 有改动 / 保存中 / 保存失败都有可读状态与提示", () => {
  const saved = saveButtonState("saved");
  const dirty = saveButtonState("dirty");
  const saving = saveButtonState("saving");
  const failed = saveButtonState("failed");

  assert.equal(saved.disabled, false);
  assert.equal(saved.hint, "已保存");
  assert.equal(dirty.disabled, false);
  assert.match(dirty.hint, /Ctrl\+S/);
  assert.equal(saving.label, "保存中");
  assert.match(saving.hint, /正在保存/);
  assert.equal(failed.label, "重试保存");
  assert.match(failed.hint, /重试/);
  assert.equal(new Set([saved.hint, dirty.hint, saving.hint, failed.hint]).size, 4);
});
