import assert from "node:assert/strict";
import { test } from "node:test";
import {
  folderNameOf,
  renameFolderFieldOf,
  renameFolderUnchanged,
} from "./folderRename.ts";
import { folderDialogErrorField } from "./folderDialog.ts";

test("文件夹行内编辑的初始名称取最后一段路径", () => {
  assert.equal(folderNameOf("工作"), "工作");
  assert.equal(folderNameOf("工作/会议记录"), "会议记录");
  assert.equal(folderNameOf("a/b/c"), "c");
  assert.equal(folderNameOf(""), "");
});

test("重命名错误归属：名称校验与重名在字段处显示，其余错误不标记输入框", () => {
  for (const code of [1002, 1003, 1004, 1005]) {
    assert.equal(renameFolderFieldOf(code), "name", String(code));
  }
  for (const code of [1001, 1006, 1007, 2003, 2004, 2007, 2008, 9999]) {
    assert.equal(renameFolderFieldOf(code), null, String(code));
  }
  // 新建文件夹弹窗的名称错误映射与行内重命名保持一致（含 1004）。
  for (const code of [1002, 1003, 1004, 1005]) {
    assert.equal(folderDialogErrorField(code), "name", String(code));
  }
  assert.equal(folderDialogErrorField(1001), "location");
  assert.equal(folderDialogErrorField(2005), null);
});

test("名称完全没改时不发请求；同名大小写变化仍交后端判断", () => {
  assert.equal(renameFolderUnchanged("工作/会议", "会议"), true);
  assert.equal(renameFolderUnchanged("工作/会议", "会议记录"), false);
  assert.equal(renameFolderUnchanged("工作/Work", "work"), false);
});
