import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "./api/cache.ts";
import { createEvents } from "./api/events.ts";
import type { EventSource } from "./api/events.ts";
import { startExternalChanges } from "./app-events.ts";
import { createAutosaveStore } from "./features/autosave/store.ts";
import { createEditorStore } from "./features/editor/store.ts";
import { createImageStore } from "./features/image/store.ts";
import { createWorkspaceStore } from "./features/workspace/store.ts";
import type { Note } from "./shared/types.ts";

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    title: "一",
    path: "一.md",
    tags: [],
    body: "旧正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function fakeSource(): EventSource & { emit(payload: unknown): void } {
  const listeners = new Set<(payload: unknown) => void>();
  return {
    on(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emit(payload) {
      for (const listener of [...listeners]) {
        listener(payload);
      }
    },
  };
}

async function harness(initial: Note[]) {
  const cache = createCache(async () => ({ ok: true, data: initial }));
  await cache.load();
  const editor = createEditorStore(cache);
  const workspace = createWorkspaceStore();
  const image = createImageStore({
    saveImage: async () => ({ ok: true, data: "media/2026/x.png" }),
  });
  const autosave = createAutosaveStore({
    save: async (id, body) => {
      const current = cache.getById(id);
      if (current === undefined) {
        return { ok: false, code: 1001, message: "不在了" };
      }
      return { ok: true, data: { ...current, body } };
    },
    draftOf: (id) => image.toDisk(editor.bodyOf(id)),
    blockedReasonOf: (id) => image.blockedReason(editor.bodyOf(id)),
    savedOf: (id) => cache.getById(id)?.body,
    titleOf: (id) => cache.getById(id)?.title ?? "这篇笔记",
  });
  const source = fakeSource();
  const events = createEvents(cache, source);
  let left = 0;
  const prepared: string[] = [];
  const off = startExternalChanges({
    events,
    autosave,
    editor,
    image,
    workspace,
    leaveEditor: () => {
      left += 1;
    },
    prepareBody: (id) => {
      prepared.push(id);
    },
  });
  function open(id: string): void {
    workspace.open(id);
    const current = cache.getById(id);
    if (current !== undefined) {
      editor.setBody(id, current.body);
    }
  }
  function openIds(): (string | null)[] {
    return [workspace.get().activeId, ...workspace.get().tabs];
  }
  return {
    cache,
    editor,
    workspace,
    autosave,
    source,
    off,
    open,
    openIds,
    prepared,
    left: () => left,
  };
}

test("外部改动同步到打开的编辑器与自动保存基线，不改页签", async () => {
  const h = await harness([note(), note({ id: "n2", title: "二", path: "二.md" })]);
  h.open("n1");
  h.open("n2");
  assert.equal(h.workspace.get().activeId, "n2");

  h.source.emit({ kind: "updated", note: note({ body: "外部新正文", mtime: 222 }) });

  assert.equal(h.cache.getById("n1")?.body, "外部新正文");
  assert.equal(h.editor.bodyOf("n1"), "外部新正文");
  assert.equal(h.autosave.phaseOf("n1"), "saved");
  assert.equal(h.workspace.get().activeId, "n2");
  assert.equal(h.left(), 0);
});

test("有草稿时正文不同的外部改动不盖草稿，也不换副本的 mtime", async () => {
  const h = await harness([note()]);
  h.open("n1");
  h.editor.setBody("n1", "我的草稿");
  assert.equal(h.autosave.phaseOf("n1"), "dirty");

  h.source.emit({ kind: "updated", note: note({ body: "外部又改", mtime: 999 }) });

  assert.equal(h.cache.getById("n1")?.body, "旧正文");
  assert.equal(h.cache.getById("n1")?.mtime, 111);
  assert.equal(h.editor.bodyOf("n1"), "我的草稿");
  assert.equal(h.autosave.phaseOf("n1"), "dirty");
});

test("有草稿时纯改名只换副本路径，草稿与自动保存状态不被打断", async () => {
  const h = await harness([note()]);
  h.open("n1");
  h.editor.setBody("n1", "我的草稿");

  h.source.emit({
    kind: "updated",
    note: note({ id: "n1", title: "改名", path: "改名.md", mtime: 333 }),
  });

  assert.equal(h.cache.get("一.md"), undefined);
  assert.equal(h.cache.getById("n1")?.path, "改名.md");
  assert.equal(h.editor.bodyOf("n1"), "我的草稿");
  assert.equal(h.autosave.phaseOf("n1"), "dirty");
});

test("外部新增放进副本，不碰打开着的页签", async () => {
  const h = await harness([note()]);
  h.open("n1");

  h.source.emit({
    kind: "added",
    note: note({ id: "n3", title: "三", path: "三.md", body: "新来的", mtime: 300 }),
  });

  assert.equal(h.cache.get("三.md")?.body, "新来的");
  assert.deepEqual(h.workspace.get().tabs, ["n1"]);
  assert.equal(h.autosave.phaseOf("n3"), "saved");
  assert.equal(h.left(), 0);
});

test("外部删除：关掉页签、忘掉草稿与自动保存，当前页换到相邻页", async () => {
  const h = await harness([note(), note({ id: "n2", title: "二", path: "二.md" })]);
  h.open("n1");
  h.open("n2");

  h.source.emit({ kind: "removed", id: "n2", path: "二.md" });

  assert.equal(h.cache.getById("n2"), undefined);
  assert.deepEqual(h.workspace.get().tabs, ["n1"]);
  assert.equal(h.workspace.get().activeId, "n1");
  assert.equal(h.editor.hasDraft("n2"), false);
  assert.deepEqual(h.prepared, ["n1"]);
  assert.equal(h.left(), 1);
});

test("有草稿的笔记被外部删除：页签、副本与草稿都保住", async () => {
  const h = await harness([note()]);
  h.open("n1");
  h.editor.setBody("n1", "我的草稿");

  h.source.emit({ kind: "removed", id: "n1", path: "一.md" });

  assert.equal(h.cache.getById("n1")?.id, "n1");
  assert.deepEqual(h.workspace.get().tabs, ["n1"]);
  assert.equal(h.editor.bodyOf("n1"), "我的草稿");
  assert.equal(h.autosave.phaseOf("n1"), "dirty");
  assert.equal(h.left(), 0);
});
