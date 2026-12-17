import assert from "node:assert/strict";
import { test } from "node:test";
import { motionExitMs, surfaceMotionAction } from "./motion.ts";

type MotionGlobal = { window?: { matchMedia(query: string): { matches: boolean } } };

function withReducedMotion(reduced: boolean, run: () => void): void {
  const holder = globalThis as unknown as MotionGlobal;
  const original = holder.window;
  holder.window = {
    matchMedia: (query: string) => ({ matches: reduced && query.includes("reduce") }),
  };
  try {
    run();
  } finally {
    if (original === undefined) {
      delete holder.window;
    } else {
      holder.window = original;
    }
  }
}

test("动效退场挂载时长按预设档位返回", () => {
  withReducedMotion(false, () => {
    assert.ok(motionExitMs("dialog") > 0);
    assert.ok(motionExitMs("menu") > 0);
    assert.ok(motionExitMs("tooltip") > 0);
    assert.ok(motionExitMs("toast") > 0);
    assert.ok(motionExitMs("dot") > 0);
    assert.ok(motionExitMs("dialog") >= motionExitMs("menu"));
  });
});

test("减少动态时所有退场挂载时长归零，调用方立即卸载", () => {
  withReducedMotion(true, () => {
    assert.equal(motionExitMs("dialog"), 0);
    assert.equal(motionExitMs("menu"), 0);
    assert.equal(motionExitMs("tooltip"), 0);
    assert.equal(motionExitMs("toast"), 0);
    assert.equal(motionExitMs("dot"), 0);
  });
});

test("Portal 内容未挂载时不动效，内容真正挂载后同一打开状态才入场，关掉仍按退场处理", () => {
  // 首次打开：mounted 已为 true，但 Radix Portal 的内容节点还没出现。
  assert.equal(surfaceMotionAction(true, false, false), "idle");
  // 内容节点挂载（node 信号变化触发 effect），同一 open/mounted/exiting 状态补播入场。
  assert.equal(surfaceMotionAction(true, false, true), "enter");
  // 退场中保持挂载并播放退场；卸载后不再动效。
  assert.equal(surfaceMotionAction(true, true, true), "exit");
  assert.equal(surfaceMotionAction(false, true, true), "idle");
});
