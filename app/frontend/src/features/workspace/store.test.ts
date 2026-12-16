import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkspaceStore } from "./store.ts";

test("打开按顺序加页签并成为当前页；再打开同一篇只切过去", () => {
  const workspace = createWorkspaceStore();

  workspace.open("a");
  workspace.open("b");
  assert.deepEqual(workspace.get(), { tabs: ["a", "b"], activeId: "b" });

  workspace.open("a");
  assert.deepEqual(workspace.get(), { tabs: ["a", "b"], activeId: "a" });

  let notified = 0;
  workspace.subscribe(() => {
    notified += 1;
  });
  workspace.open("a");
  assert.equal(notified, 0);
});

test("activate 只认已经开着的；没开着不动", () => {
  const workspace = createWorkspaceStore();
  workspace.open("a");
  workspace.open("b");

  workspace.activate("a");
  assert.equal(workspace.get().activeId, "a");

  workspace.activate("没有这篇");
  assert.deepEqual(workspace.get(), { tabs: ["a", "b"], activeId: "a" });
});

test("关当前页：先选右边，关的是最后一个就选左边", () => {
  const workspace = createWorkspaceStore();
  workspace.open("a");
  workspace.open("b");
  workspace.open("c");

  workspace.activate("b");
  workspace.close("b");
  assert.deepEqual(workspace.get(), { tabs: ["a", "c"], activeId: "c" });

  workspace.close("c");
  assert.deepEqual(workspace.get(), { tabs: ["a"], activeId: "a" });

  workspace.close("a");
  assert.deepEqual(workspace.get(), { tabs: [], activeId: null });
});

test("关不是当前页的页签：当前页不变", () => {
  const workspace = createWorkspaceStore();
  workspace.open("a");
  workspace.open("b");

  workspace.close("a");
  assert.deepEqual(workspace.get(), { tabs: ["b"], activeId: "b" });

  workspace.activate("b");
  workspace.close("b");
  assert.deepEqual(workspace.get(), { tabs: [], activeId: null });
});

test("关掉再打开：重新排在最后", () => {
  const workspace = createWorkspaceStore();
  workspace.open("a");
  workspace.open("b");
  workspace.close("a");
  workspace.open("a");

  assert.deepEqual(workspace.get(), { tabs: ["b", "a"], activeId: "a" });
});
