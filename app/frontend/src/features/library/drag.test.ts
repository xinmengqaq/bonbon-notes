import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DRAG_AUTOSCROLL_MAX,
  DRAG_HOVER_EXPAND_MS,
  autoScrollVelocity,
  cancelDragSession,
  claimDragDrop,
  createDragAutoScroller,
  createDragHoverExpander,
  createDragSession,
  dragDropAllowed,
  dragDropReason,
  dragStartPlan,
  dropDestinationOf,
} from "./drag.ts";
import type { DragAutoScrollScheduler, TimerHost } from "./drag.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";

test("拖拽来源：已选中行带走归并后的整个选区，未选中行只带自己并转为单选", () => {
  const parent = folderSelectionItem("工作");
  const childNote = noteSelectionItem({ id: "n1", path: "工作/周一.md" });
  const noteA = noteSelectionItem({ id: "n2", path: "根A.md" });
  const noteB = noteSelectionItem({ id: "n3", path: "学习/B.md" });
  const state = {
    selected: [childNote, parent, noteA, noteB],
    focus: noteA,
    anchor: noteA,
  };

  // 拖拽任一已选中行：父子归并后保留最上层与夹外对象，顺序沿用原选区。
  assert.deepEqual(dragStartPlan(state, parent), {
    items: [parent, noteA, noteB],
    selectRow: false,
  });
  assert.deepEqual(dragStartPlan(state, noteB), {
    items: [parent, noteA, noteB],
    selectRow: false,
  });

  // 拖拽未选中行：只发起该项，并提示调用方先单选它。
  const other = noteSelectionItem({ id: "n4", path: "根C.md" });
  assert.deepEqual(dragStartPlan(state, other), {
    items: [other],
    selectRow: true,
  });
});

test("投放目标：文件夹自身、笔记所在目录、根目录笔记归入根", () => {
  assert.equal(dropDestinationOf("folder", "工作/会议"), "工作/会议");
  assert.equal(dropDestinationOf("note", "工作/会议/周一.md"), "工作/会议");
  assert.equal(dropDestinationOf("note", "根.md"), "");
});

test("拖放禁止规则：自身/后代/移动原位置阻止，复制同目录允许，工作与工作备份不是父子", () => {
  const folder = folderSelectionItem("工作");
  const folderChild = folderSelectionItem("工作/会议");
  const siblingPrefix = folderSelectionItem("工作备份");
  const noteInWork = noteSelectionItem({ id: "n1", path: "工作/一.md" });
  const noteRoot = noteSelectionItem({ id: "n2", path: "根.md" });

  assert.equal(dragDropAllowed([noteInWork], "学习", "move"), true);
  assert.equal(dragDropAllowed([folder], "学习", "move"), true);
  assert.equal(dragDropReason([folder], "工作", "move"), "self");
  assert.equal(dragDropReason([folder], "工作", "copy"), "self");
  assert.equal(dragDropReason([folder], "工作/会议", "move"), "inside");
  assert.equal(dragDropReason([folder], "工作/会议/子", "copy"), "inside");
  assert.equal(dragDropReason([folderChild], "工作", "move"), "current");
  assert.equal(dragDropReason([folderSelectionItem("学习")], "工作", "move"), null);
  assert.equal(dragDropReason([folderChild], "工作/其他", "move"), null);
  assert.equal(dragDropReason([folder], "工作备份", "move"), null);
  assert.equal(dragDropReason([siblingPrefix], "工作", "move"), null);

  assert.equal(dragDropReason([noteInWork], "工作", "move"), "current");
  assert.equal(dragDropReason([noteInWork], "工作", "copy"), null);
  assert.equal(dragDropReason([noteRoot], "", "move"), "current");
  assert.equal(dragDropReason([noteRoot], "", "copy"), null);
  // 多选里只要还有对象需要移动/复制，目标仍然有效。
  assert.equal(dragDropReason([noteInWork, noteRoot], "工作", "move"), null);
  assert.equal(dragDropReason([noteInWork, noteRoot], "", "copy"), null);
  assert.equal(dragDropReason([], "学习", "move"), "empty");
});

test("同一次拖拽的投放只认领一次；取消后的会话不再认领", () => {
  const items = [noteSelectionItem({ id: "n1", path: "一.md" })];
  const session = createDragSession(1, items);
  assert.equal(claimDragDrop(session), session);
  assert.equal(session.submitted, true);
  assert.equal(claimDragDrop(session), null);
  assert.equal(claimDragDrop(null), null);

  const cancelled = createDragSession(2, items);
  cancelDragSession(cancelled);
  assert.equal(claimDragDrop(cancelled), null);
  assert.equal(cancelled.submitted, false);
});

function fakeTimers() {
  let next = 1;
  const entries = new Map<number, { callback: () => void; ms: number }>();
  const timers: TimerHost = {
    setTimeout(callback, ms) {
      const id = next;
      next += 1;
      entries.set(id, { callback, ms });
      return id;
    },
    clearTimeout(handle) {
      entries.delete(handle as number);
    },
  };
  return {
    timers,
    count: () => entries.size,
    delayOfFirst: () => [...entries.values()][0]?.ms ?? null,
    runAll() {
      const pending = [...entries.values()];
      entries.clear();
      for (const entry of pending) {
        entry.callback();
      }
    },
  };
}

test("悬停折叠文件夹延迟后展开；同一路径不重置计时，换目标或取消不误展开", () => {
  const fake = fakeTimers();
  const expanded: string[] = [];
  const expander = createDragHoverExpander((path) => expanded.push(path), undefined, fake.timers);

  expander.hover("");
  assert.equal(fake.count(), 0);

  expander.hover("工作");
  assert.equal(fake.count(), 1);
  assert.equal(fake.delayOfFirst(), DRAG_HOVER_EXPAND_MS);
  expander.hover("工作");
  assert.equal(fake.count(), 1);

  expander.hover("学习");
  assert.equal(fake.count(), 1);
  fake.runAll();
  assert.deepEqual(expanded, ["学习"]);

  expander.hover("工作");
  expander.cancel();
  assert.equal(fake.count(), 0);
  fake.runAll();
  assert.deepEqual(expanded, ["学习"]);

  expander.hover("日记");
  expander.dispose();
  assert.equal(fake.count(), 0);
  fake.runAll();
  assert.deepEqual(expanded, ["学习"]);
});

test("边缘自动滚动速度：靠近上下边缘与方向/距离成正比，中间与无效区域为 0", () => {
  const top = 100;
  const bottom = 500;
  assert.equal(autoScrollVelocity(top - 10, top, bottom), -DRAG_AUTOSCROLL_MAX);
  assert.equal(autoScrollVelocity(top, top, bottom), -DRAG_AUTOSCROLL_MAX);
  assert.equal(autoScrollVelocity(top + 14, top, bottom), -6);
  assert.equal(autoScrollVelocity(top + 27, top, bottom), -1);
  assert.equal(autoScrollVelocity(top + 28, top, bottom), 0);
  assert.equal(autoScrollVelocity(300, top, bottom), 0);
  assert.equal(autoScrollVelocity(bottom - 27, top, bottom), 1);
  assert.equal(autoScrollVelocity(bottom - 14, top, bottom), 6);
  assert.equal(autoScrollVelocity(bottom, top, bottom), DRAG_AUTOSCROLL_MAX);
  assert.equal(autoScrollVelocity(bottom + 30, top, bottom), DRAG_AUTOSCROLL_MAX);
  assert.equal(autoScrollVelocity(300, top, top), 0);
});

function fakeScheduler() {
  let next = 1;
  const pending = new Map<number, () => void>();
  const scheduler: DragAutoScrollScheduler = {
    request(callback) {
      const id = next;
      next += 1;
      pending.set(id, callback);
      return id;
    },
    cancel(handle) {
      pending.delete(handle as number);
    },
  };
  return {
    scheduler,
    pendingCount: () => pending.size,
    runNext() {
      const first = pending.entries().next();
      if (first.done === true) {
        return false;
      }
      const [id, callback] = first.value;
      pending.delete(id);
      callback();
      return true;
    },
  };
}

test("边缘自动滚动循环：单一循环不叠加，速度归零或 stop 取消帧回调", () => {
  const fake = fakeScheduler();
  const scrolled: number[] = [];
  const scroller = createDragAutoScroller((dy) => scrolled.push(dy), fake.scheduler);

  scroller.setVelocity(10);
  scroller.setVelocity(8);
  assert.equal(fake.pendingCount(), 1);
  assert.equal(fake.runNext(), true);
  assert.deepEqual(scrolled, [8]);
  assert.equal(fake.pendingCount(), 1);

  assert.equal(fake.runNext(), true);
  assert.deepEqual(scrolled, [8, 8]);
  assert.equal(fake.pendingCount(), 1);

  scroller.setVelocity(0);
  assert.equal(fake.pendingCount(), 0);
  assert.equal(fake.runNext(), false);

  scroller.setVelocity(-4);
  assert.equal(fake.pendingCount(), 1);
  assert.equal(fake.runNext(), true);
  assert.deepEqual(scrolled, [8, 8, -4]);
  scroller.stop();
  assert.equal(fake.pendingCount(), 0);
  assert.equal(fake.runNext(), false);
  scroller.setVelocity(Number.NaN);
  assert.equal(fake.pendingCount(), 0);
});
