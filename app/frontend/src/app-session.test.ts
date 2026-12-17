import assert from "node:assert/strict";
import { test } from "node:test";
import {
  FLUSH_FAILED_MESSAGE,
  changeWorkspace,
  createSession,
  unbindWorkspace,
} from "./app-session.ts";
import type { Session, SwitchableSession, WorkspaceSwitchDeps } from "./app-session.ts";
import type { Outcome } from "./shared/call.ts";
import type { RootInfo } from "./shared/types.ts";

interface HarnessOptions {
  flush?: () => Promise<boolean>;
  failureMessage?: string;
  pickRoot?: () => Promise<Outcome<RootInfo | null>>;
  unbindRoot?: () => Promise<Outcome<unknown>>;
}

function harness(options: HarnessOptions = {}) {
  const calls: string[] = [];
  const current: SwitchableSession = {
    api: {
      pickRoot: async () => {
        calls.push("pickRoot");
        return options.pickRoot === undefined
          ? { ok: true, data: { path: "/库", recovered: true } }
          : options.pickRoot();
      },
      unbindRoot: async () => {
        calls.push("unbindRoot");
        return options.unbindRoot === undefined ? { ok: true, data: null } : options.unbindRoot();
      },
    },
    autosave: {
      flush: async () => {
        calls.push("flush");
        return options.flush === undefined ? true : options.flush();
      },
      failure: () => {
        calls.push("failure");
        return options.failureMessage === undefined
          ? null
          : { id: "n1", title: "一", message: options.failureMessage };
      },
      dispose: () => calls.push("autosave.dispose"),
    },
    image: { dispose: () => calls.push("image.dispose") },
  };
  let replaced: Session | null = null;
  const deps: WorkspaceSwitchDeps = {
    current,
    boot: {
      setRoot: (root, recovered) => calls.push(`setRoot:${root}:${recovered}`),
      clearRoot: () => calls.push("clearRoot"),
    },
    newSession: () => {
      calls.push("newSession");
      return createSession();
    },
    replaceSession: (next) => {
      calls.push("replaceSession");
      replaced = next;
    },
  };
  return { deps, calls, replaced: () => replaced };
}

test("换库前 flush 失败返回失败原因，不 dispose、不换会话、不选夹", async () => {
  const h = harness({
    flush: async () => false,
    failureMessage: "图片还没存好",
  });

  assert.deepEqual(await changeWorkspace(h.deps), {
    status: "failed",
    message: "图片还没存好",
  });
  assert.deepEqual(h.calls, ["flush", "failure"]);
  assert.equal(h.replaced(), null);
});

test("flush 抛错按未保存处理，没有失败详情时用固定提示", async () => {
  const h = harness({
    flush: async () => {
      throw new Error("桥断了");
    },
  });

  assert.deepEqual(await changeWorkspace(h.deps), {
    status: "failed",
    message: FLUSH_FAILED_MESSAGE,
  });
  assert.deepEqual(h.calls, ["flush", "failure"]);
  assert.equal(h.replaced(), null);
});

test("换库选夹失败保留旧会话，取消返回 cancelled", async () => {
  const failed = harness({
    pickRoot: async () => ({ ok: false, code: 4003, message: "这个文件夹不能写入" }),
  });
  assert.deepEqual(await changeWorkspace(failed.deps), {
    status: "failed",
    message: "这个文件夹不能写入",
  });
  assert.deepEqual(failed.calls, ["flush", "pickRoot"]);
  assert.equal(failed.replaced(), null);

  const cancelled = harness({
    pickRoot: async () => ({ ok: true, data: null }),
  });
  assert.deepEqual(await changeWorkspace(cancelled.deps), { status: "cancelled" });
  assert.deepEqual(cancelled.calls, ["flush", "pickRoot"]);
  assert.equal(cancelled.replaced(), null);
});

test("换库成功先 dispose 旧会话再建新会话，并同步新库根与恢复信号", async () => {
  const h = harness();

  assert.deepEqual(await changeWorkspace(h.deps), { status: "done" });
  assert.deepEqual(h.calls, [
    "flush",
    "pickRoot",
    "autosave.dispose",
    "image.dispose",
    "newSession",
    "replaceSession",
    "setRoot:/库:true",
  ]);
  assert.notEqual(h.replaced(), null);
});

test("解绑前 flush 或 unbindRoot 失败都保留旧会话", async () => {
  const flushFailed = harness({
    flush: async () => false,
    failureMessage: "还有内容没保存好",
  });
  assert.deepEqual(await unbindWorkspace(flushFailed.deps), {
    status: "failed",
    message: "还有内容没保存好",
  });
  assert.deepEqual(flushFailed.calls, ["flush", "failure"]);
  assert.equal(flushFailed.replaced(), null);

  const unbindFailed = harness({
    unbindRoot: async () => ({ ok: false, code: 2003, message: "没法解除绑定" }),
  });
  assert.deepEqual(await unbindWorkspace(unbindFailed.deps), {
    status: "failed",
    message: "没法解除绑定",
  });
  assert.deepEqual(unbindFailed.calls, ["flush", "unbindRoot"]);
  assert.equal(unbindFailed.replaced(), null);
});

test("解绑成功先 dispose 旧会话再建新会话，并回到首启选夹页", async () => {
  const h = harness();

  assert.deepEqual(await unbindWorkspace(h.deps), { status: "done" });
  assert.deepEqual(h.calls, [
    "flush",
    "unbindRoot",
    "autosave.dispose",
    "image.dispose",
    "newSession",
    "replaceSession",
    "clearRoot",
  ]);
  assert.notEqual(h.replaced(), null);
});
