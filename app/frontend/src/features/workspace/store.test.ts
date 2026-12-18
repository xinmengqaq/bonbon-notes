import assert from "node:assert/strict";
import { test } from "node:test";
import { noteKey } from "../../shared/target.ts";
import type { NoteRef } from "../../shared/types.ts";
import { createWorkspaceStore } from "./store.ts";

function ref(id: string, path = `${id}.md`): NoteRef {
  return { id, path };
}

test("打开按目标身份加页签并成为当前页；再打开同一篇只切过去", () => {
  const workspace = createWorkspaceStore();
  const a = ref("a");
  const b = ref("b");

  workspace.open(a);
  workspace.open(b);
  assert.deepEqual(workspace.get(), { tabs: [a, b], active: b });

  workspace.open(a);
  assert.deepEqual(workspace.get(), { tabs: [a, b], active: a });

  let notified = 0;
  workspace.subscribe(() => {
    notified += 1;
  });
  workspace.open(a);
  assert.equal(notified, 0);
});

test("同 id 不同路径是两个可区分的页签", () => {
  const workspace = createWorkspaceStore();
  const a = ref("same", "a.md");
  const b = ref("same", "b.md");

  workspace.open(a);
  workspace.open(b);

  assert.deepEqual(workspace.get(), { tabs: [a, b], active: b });
  workspace.activate(noteKey(a));
  assert.deepEqual(workspace.get().active, a);
});

test("activate 只认已经开着的；没开着不动", () => {
  const workspace = createWorkspaceStore();
  const a = ref("a");
  const b = ref("b");
  workspace.open(a);
  workspace.open(b);

  workspace.activate(noteKey(a));
  assert.deepEqual(workspace.get().active, a);

  workspace.activate(noteKey(ref("missing")));
  assert.deepEqual(workspace.get(), { tabs: [a, b], active: a });
});

test("关当前页：先选右边，关的是最后一个就选左边", () => {
  const workspace = createWorkspaceStore();
  const a = ref("a");
  const b = ref("b");
  const c = ref("c");
  workspace.open(a);
  workspace.open(b);
  workspace.open(c);

  workspace.activate(noteKey(b));
  workspace.close(noteKey(b));
  assert.deepEqual(workspace.get(), { tabs: [a, c], active: c });

  workspace.close(noteKey(c));
  assert.deepEqual(workspace.get(), { tabs: [a], active: a });

  workspace.close(noteKey(a));
  assert.deepEqual(workspace.get(), { tabs: [], active: null });
});

test("关不是当前页的页签：当前页不变", () => {
  const workspace = createWorkspaceStore();
  const a = ref("a");
  const b = ref("b");
  workspace.open(a);
  workspace.open(b);

  workspace.close(noteKey(a));
  assert.deepEqual(workspace.get(), { tabs: [b], active: b });

  workspace.activate(noteKey(b));
  workspace.close(noteKey(b));
  assert.deepEqual(workspace.get(), { tabs: [], active: null });
});

test("关掉再打开：重新排在最后", () => {
  const workspace = createWorkspaceStore();
  const a = ref("a");
  const b = ref("b");
  workspace.open(a);
  workspace.open(b);
  workspace.close(noteKey(a));
  workspace.open(a);

  assert.deepEqual(workspace.get(), { tabs: [b, a], active: a });
});

test("显式改名保留原页签位置与当前选中态，同 id 其他路径不参与配对", () => {
  const workspace = createWorkspaceStore();
  const first = ref("same", "a.md");
  const second = ref("same", "b.md");
  const third = ref("c", "c.md");
  workspace.open(first);
  workspace.open(second);
  workspace.open(third);
  workspace.activate(noteKey(second));

  const renamed = ref("same", "renamed.md");
  workspace.rename(second, renamed);

  assert.deepEqual(workspace.get(), {
    tabs: [first, renamed, third],
    active: renamed,
  });

  // 关掉改名后的页签不会碰到同 id 的 first。
  workspace.close(noteKey(renamed));
  assert.deepEqual(workspace.get(), { tabs: [first, third], active: third });
});
