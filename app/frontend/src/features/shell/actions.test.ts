import assert from "node:assert/strict";
import { test } from "node:test";
import { createActionTable } from "./actions.ts";

test("按 id 分发并传入上下文；未登记的 id 返回 false 且不抛错", async () => {
  const calls: string[] = [];
  const table = createActionTable<{ noteId: string }>([
    {
      id: "edit",
      label: "编辑",
      run: ({ noteId }) => {
        calls.push(`edit:${noteId}`);
      },
    },
  ]);

  assert.equal(await table.run("edit", { noteId: "n1" }), true);
  assert.equal(await table.run("delete", { noteId: "n1" }), false);
  assert.equal(await table.run("", { noteId: "n1" }), false);
  assert.deepEqual(calls, ["edit:n1"]);
});

test("异步动作等待完成后才返回", async () => {
  const calls: string[] = [];
  const table = createActionTable<number>([
    {
      id: "duplicate",
      label: "复制一份",
      run: async (count) => {
        await Promise.resolve();
        calls.push(`count:${count}`);
      },
    },
  ]);

  assert.equal(await table.run("duplicate", 2), true);
  assert.deepEqual(calls, ["count:2"]);
});

test("菜单项按给定顺序取已登记动作，未登记跳过", () => {
  const table = createActionTable([
    { id: "edit", label: "编辑", run: () => {} },
    { id: "duplicate", label: "复制一份", run: () => {} },
    { id: "delete", label: "删除", run: () => {} },
  ]);

  assert.deepEqual(table.items(["delete", "missing", "edit"]), [
    { id: "delete", label: "删除" },
    { id: "edit", label: "编辑" },
  ]);
});

test("register 返回只注销自己那一版的函数；替换后旧注销不影响新动作", async () => {
  const calls: string[] = [];
  const table = createActionTable();

  const first = table.register({
    id: "edit",
    label: "旧编辑",
    run: () => {
      calls.push("old");
    },
  });
  const second = table.register({
    id: "edit",
    label: "编辑",
    run: () => {
      calls.push("new");
    },
  });

  assert.deepEqual(table.items(["edit"]), [{ id: "edit", label: "编辑" }]);
  first();
  assert.equal(table.has("edit"), true);
  await table.run("edit", undefined);
  assert.deepEqual(calls, ["new"]);

  second();
  assert.equal(table.has("edit"), false);
  assert.equal(await table.run("edit", undefined), false);
});

test("all 按登记顺序返回带分类与关键词的元数据，items 同样带出", () => {
  const table = createActionTable([
    { id: "new-note", label: "新建笔记", category: "笔记", keywords: ["写一页"], run: () => {} },
    { id: "edit", label: "编辑", run: () => {} },
  ]);

  assert.deepEqual(table.all(), [
    { id: "new-note", label: "新建笔记", category: "笔记", keywords: ["写一页"] },
    { id: "edit", label: "编辑" },
  ]);
  assert.deepEqual(table.items(["edit"]), [{ id: "edit", label: "编辑" }]);
});

test("空动作 id 拒绝登记", () => {
  const table = createActionTable();
  assert.throws(() => table.register({ id: "   ", label: "空", run: () => {} }));
  assert.throws(() => createActionTable([{ id: "", label: "空", run: () => {} }]));
});
