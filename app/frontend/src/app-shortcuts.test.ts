import assert from "node:assert/strict";
import { test } from "node:test";
import { installSaveShortcut } from "./app-shortcuts.ts";
import type { KeydownHost } from "./app-shortcuts.ts";
import type { SaveFailure } from "./features/autosave/store.ts";

interface FakeEvent {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  target: EventTarget | null;
  prevented: boolean;
  preventDefault(): void;
}

function keyEvent(
  init: {
    key?: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    target?: EventTarget | null;
  } = {},
): FakeEvent {
  const event: FakeEvent = {
    key: init.key ?? "s",
    ctrlKey: init.ctrlKey ?? false,
    metaKey: init.metaKey ?? false,
    target: init.target ?? null,
    prevented: false,
    preventDefault() {
      event.prevented = true;
    },
  };
  return event;
}

function harness(
  options: {
    open?: boolean;
    failure?: SaveFailure | null;
    activeId?: string | null;
    editorTarget?: boolean;
  } = {},
) {
  const calls: string[] = [];
  let listener: ((event: KeyboardEvent) => void) | null = null;
  const host: KeydownHost = {
    addEventListener(type, callback) {
      calls.push(`add:${type}`);
      listener = callback;
    },
    removeEventListener(type, callback) {
      calls.push(`remove:${type}`);
      if (listener === callback) {
        listener = null;
      }
    },
  };
  const cleanup = installSaveShortcut({
    autosave: {
      failure: () => options.failure ?? null,
      saveNow: (id) => calls.push(`save:${id}`),
    },
    settings: { get: () => ({ open: options.open ?? false }) },
    activeId: options.activeId === undefined ? "n1" : options.activeId,
    host,
    isEditorTarget: () => options.editorTarget ?? false,
  });
  return {
    calls,
    cleanup,
    hasListener: () => listener !== null,
    emit(event: FakeEvent) {
      listener?.(event as unknown as KeyboardEvent);
    },
  };
}

test("安装监听并在清理时移除同一个监听", () => {
  const h = harness();
  assert.equal(h.hasListener(), true);
  assert.deepEqual(h.calls, ["add:keydown"]);

  h.cleanup();
  assert.equal(h.hasListener(), false);
  assert.deepEqual(h.calls, ["add:keydown", "remove:keydown"]);

  const event = keyEvent({ ctrlKey: true });
  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown", "remove:keydown"]);
});

test("Ctrl+S 和 Cmd+S 拦下默认保存页并立刻保存当前篇", () => {
  const h = harness();

  const ctrl = keyEvent({ ctrlKey: true, key: "S" });
  h.emit(ctrl);
  assert.equal(ctrl.prevented, true);

  const meta = keyEvent({ metaKey: true });
  h.emit(meta);
  assert.equal(meta.prevented, true);
  assert.deepEqual(h.calls, ["add:keydown", "save:n1", "save:n1"]);
});

test("不是保存组合键时不拦截也不保存", () => {
  const h = harness();

  for (const event of [
    keyEvent({ key: "s" }),
    keyEvent({ key: "a", ctrlKey: true }),
    keyEvent({ key: "a", metaKey: true }),
  ]) {
    h.emit(event);
    assert.equal(event.prevented, false);
  }
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("设置弹窗打开时忽略保存快捷键", () => {
  const h = harness({ open: true });
  const event = keyEvent({ ctrlKey: true });

  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("事件目标在编辑器内时交给编辑器，不拦截也不保存", () => {
  const h = harness({ editorTarget: true });
  const event = keyEvent({ ctrlKey: true });

  h.emit(event);
  assert.equal(event.prevented, false);
  assert.deepEqual(h.calls, ["add:keydown"]);
});

test("有保存失败或没有当前篇时仍拦默认保存页但不触发保存", () => {
  const failed = harness({
    failure: {
      key: "一.md|n1",
      id: "n1",
      path: "一.md",
      title: "一",
      message: "保存失败",
      code: 2002,
      kind: "io",
      disk: null,
      acknowledged: false,
      pendingAction: null,
      actionError: null,
    },
  });
  const failedEvent = keyEvent({ ctrlKey: true });
  failed.emit(failedEvent);
  assert.equal(failedEvent.prevented, true);
  assert.deepEqual(failed.calls, ["add:keydown"]);

  const empty = harness({ activeId: null });
  const emptyEvent = keyEvent({ metaKey: true });
  empty.emit(emptyEvent);
  assert.equal(emptyEvent.prevented, true);
  assert.deepEqual(empty.calls, ["add:keydown"]);
});
