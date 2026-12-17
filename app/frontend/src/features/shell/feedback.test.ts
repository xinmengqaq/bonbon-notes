import assert from "node:assert/strict";
import { test } from "node:test";
import { failureFeedback } from "./feedback.ts";

test("普通一次性失败走 Toast 并带上操作名", () => {
  assert.deepEqual(
    failureFeedback("没能删掉这一页", { code: 5002, message: "没法移进系统回收站，文件还在原处" }),
    { carrier: "toast", message: "没能删掉这一页：没法移进系统回收站，文件还在原处" },
  );
  assert.deepEqual(failureFeedback("没能复制这一页", { code: 2001, message: "没权限" }), {
    carrier: "toast",
    message: "没能复制这一页：没权限",
  });
  assert.deepEqual(failureFeedback("没能复制这一页", { code: 0, message: "出了点问题" }), {
    carrier: "toast",
    message: "没能复制这一页：出了点问题",
  });
});

test("回滚失败 2008 必须停下处理，留在确认框且不改写文案", () => {
  const message = "这次操作没完成，也没法恢复到原来的状态，请检查磁盘后重启";
  assert.deepEqual(failureFeedback("没能删掉这一页", { code: 2008, message }), {
    carrier: "dialog",
    title: "没能删掉这一页",
    message,
  });
});
