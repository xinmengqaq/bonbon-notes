import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GLOBAL_COMMAND_IDS,
  NOTE_ACTION_IDS,
  buildPaletteCommands,
  createGlobalCommands,
  createNoteActions,
  openNoteMenuAction,
  removeNote,
} from "./app-actions.ts";
import type { NoteActionContext } from "./app-actions.ts";
import type { Outcome } from "./shared/call.ts";
import type { Note } from "./shared/types.ts";

function note(id: string, title = "一"): Note {
  return {
    id,
    title,
    path: `${title}.md`,
    tags: [],
    body: "正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
}

function actionHarness() {
  const opened: Note[] = [];
  const duplicated: string[] = [];
  const requested: string[] = [];
  const failures: { title: string; failure: { code: number; message: string } }[] = [];
  let duplicateOutcome: Outcome<Note> = { ok: true, data: note("n1") };
  const notes = new Map<string, Note>([
    ["n1", note("n1")],
    ["n2", note("n2", "二")],
  ]);
  const actions = createNoteActions({
    api: {
      cache: { getById: (id) => notes.get(id) },
      duplicate: async (id) => {
        duplicated.push(id);
        return duplicateOutcome;
      },
    },
    form: {
      open: (value) => {
        opened.push(value);
      },
    },
    reportFailure: (title, failure) => {
      failures.push({ title, failure: { code: failure.code, message: failure.message } });
    },
    requestDelete: (id) => {
      requested.push(id);
    },
  });
  return {
    actions,
    opened,
    duplicated,
    requested,
    failures,
    setDuplicateOutcome(outcome: Outcome<Note>) {
      duplicateOutcome = outcome;
    },
  };
}

test("动作表按固定 id 顺序给出三个菜单项，未知 id 不触发任何行为", async () => {
  const h = actionHarness();

  assert.deepEqual([...NOTE_ACTION_IDS], ["edit", "duplicate", "delete"]);
  assert.deepEqual(h.actions.items, [
    { id: "edit", label: "编辑", category: "当前笔记", keywords: ["修改", "标题", "标签", "封面"] },
    { id: "duplicate", label: "复制一份", category: "当前笔记", keywords: ["副本", "复制"] },
    { id: "delete", label: "删除", category: "当前笔记", keywords: ["回收站", "删掉"] },
  ]);
  assert.equal(await h.actions.table.run("missing", { noteId: "n1" }), false);
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.duplicated, []);
  assert.deepEqual(h.requested, []);
  assert.deepEqual(h.failures, []);
});

test("编辑打开副本里的那篇；副本里找不到时不打开表单", async () => {
  const h = actionHarness();

  assert.equal(await h.actions.table.run("edit", { noteId: "n1" }), true);
  assert.equal(h.opened[0]?.id, "n1");

  assert.equal(await h.actions.table.run("edit", { noteId: "nope" }), true);
  assert.equal(h.opened.length, 1);
});

test("复制一份失败原样交给失败反馈（含 2008），成功不反馈", async () => {
  const h = actionHarness();
  const rollback = { ok: false as const, code: 2008, message: "回滚失败" };
  h.setDuplicateOutcome(rollback);

  await h.actions.table.run("duplicate", { noteId: "n1" });
  assert.deepEqual(h.duplicated, ["n1"]);
  assert.deepEqual(h.failures, [
    { title: "没能复制这一页", failure: { code: 2008, message: "回滚失败" } },
  ]);

  h.setDuplicateOutcome({ ok: true, data: note("n3", "三") });
  await h.actions.table.run("duplicate", { noteId: "n1" });
  assert.deepEqual(h.duplicated, ["n1", "n1"]);
  assert.equal(h.failures.length, 1);
});

test("删除动作只请求打开确认框，不直接调删除", async () => {
  const h = actionHarness();

  assert.equal(await h.actions.table.run("delete", { noteId: "n2" }), true);
  assert.deepEqual(h.requested, ["n2"]);
  assert.deepEqual(h.duplicated, []);
  assert.deepEqual(h.failures, []);
});

test("原生菜单打开失败走失败反馈；只分发 noteMenuAction 认得的协议值", async () => {
  const ran: { id: string; context: NoteActionContext }[] = [];
  const failures: { title: string; code: number }[] = [];
  const actions = {
    run: async (id: string, context: NoteActionContext) => {
      ran.push({ id, context });
      return true;
    },
  };
  const failureOutcome: Outcome<string> = { ok: false, code: 2008, message: "回滚失败" };
  await openNoteMenuAction("n1", 10, 20, {
    api: { openNoteMenu: async () => failureOutcome },
    actions,
    reportFailure: (title, failure) => {
      failures.push({ title, code: failure.code });
    },
  });
  assert.deepEqual(failures, [{ title: "没能打开笔记菜单", code: 2008 }]);
  assert.deepEqual(ran, []);

  for (const data of ["", "show"]) {
    await openNoteMenuAction("n1", 10, 20, {
      api: { openNoteMenu: async () => ({ ok: true, data }) },
      actions,
      reportFailure: () => {
        failures.push({ title: "不该反馈", code: 0 });
      },
    });
  }
  assert.deepEqual(ran, []);
  assert.equal(failures.length, 1);

  await openNoteMenuAction("n1", 10, 20, {
    api: { openNoteMenu: async () => ({ ok: true, data: "duplicate" }) },
    actions,
    reportFailure: () => {
      failures.push({ title: "不该反馈", code: 0 });
    },
  });
  assert.deepEqual(ran, [{ id: "duplicate", context: { noteId: "n1" } }]);
  assert.equal(failures.length, 1);
});

function removeHarness(options: { outcome?: Outcome<unknown>; nextActive?: string | null } = {}) {
  const calls: string[] = [];
  const outcome: Outcome<unknown> = options.outcome ?? { ok: true, data: null };
  const deps = {
    api: {
      remove: async (id: string) => {
        calls.push(`remove:${id}`);
        return outcome;
      },
    },
    autosave: {
      forget: (id: string) => calls.push(`autosave.forget:${id}`),
    },
    editor: {
      forget: (id: string) => calls.push(`editor.forget:${id}`),
    },
    workspace: {
      close: (id: string) => calls.push(`workspace.close:${id}`),
      get: () => {
        calls.push("workspace.get");
        return { tabs: [], activeId: options.nextActive ?? null };
      },
    },
    leaveEditor: () => calls.push("leaveEditor"),
    prepareBody: (id: string) => calls.push(`prepareBody:${id}`),
    reportFailure: (title: string, failure: { code: number }) =>
      calls.push(`reportFailure:${title}:${failure.code}`),
  };
  return { deps, calls };
}

test("删除失败只走失败反馈，不动草稿、页签与相邻页", async () => {
  const h = removeHarness({
    outcome: { ok: false, code: 2008, message: "回滚失败" },
    nextActive: "n2",
  });

  await removeNote("n1", h.deps);
  assert.deepEqual(h.calls, ["remove:n1", "reportFailure:没能删掉这一页:2008"]);
});

test("删除成功按顺序忘掉自动保存与草稿、关页签，再准备相邻页正文", async () => {
  const h = removeHarness({ nextActive: "n2" });

  await removeNote("n1", h.deps);
  assert.deepEqual(h.calls, [
    "remove:n1",
    "autosave.forget:n1",
    "editor.forget:n1",
    "leaveEditor",
    "workspace.close:n1",
    "workspace.get",
    "prepareBody:n2",
  ]);
});

test("删除后没有相邻页时不准备正文", async () => {
  const h = removeHarness({ nextActive: null });

  await removeNote("n1", h.deps);
  assert.deepEqual(h.calls, [
    "remove:n1",
    "autosave.forget:n1",
    "editor.forget:n1",
    "leaveEditor",
    "workspace.close:n1",
    "workspace.get",
  ]);
});

test("全局命令按登记顺序列出元数据，保存只作用当前篇，无当前页不出现保存命令", async () => {
  const calls: string[] = [];
  const global = createGlobalCommands({
    openCreate: () => calls.push("openCreate"),
    saveNow: (id) => calls.push(`saveNow:${id}`),
    refreshOrder: () => calls.push("refreshOrder"),
    openSettings: () => calls.push("openSettings"),
  });

  assert.deepEqual([...GLOBAL_COMMAND_IDS], [
    "new-note",
    "save",
    "refresh-order",
    "open-settings",
  ]);
  assert.deepEqual(
    global.items.map((item) => item.id),
    ["new-note", "save", "refresh-order", "open-settings"],
  );
  assert.equal(await global.table.run("new-note", { activeNoteId: null }), true);
  assert.equal(await global.table.run("save", { activeNoteId: null }), true);
  assert.equal(await global.table.run("save", { activeNoteId: "n1" }), true);
  assert.equal(await global.table.run("refresh-order", { activeNoteId: "n1" }), true);
  assert.equal(await global.table.run("open-settings", { activeNoteId: "n1" }), true);
  assert.deepEqual(calls, [
    "openCreate",
    "saveNow:n1",
    "refreshOrder",
    "openSettings",
  ]);
});

test("命令面板命令由动作表元数据拼成：有当前页时带笔记动作，无当前页时不出现保存与笔记动作", async () => {
  const h = actionHarness();
  const global = createGlobalCommands({
    openCreate: () => {},
    saveNow: () => {},
    refreshOrder: () => {},
    openSettings: () => {},
  });

  const withNote = buildPaletteCommands({
    noteActions: h.actions.table,
    globalCommands: global.table,
    activeNoteId: "n1",
  });
  assert.deepEqual(
    withNote.map((command) => command.id),
    ["new-note", "save", "refresh-order", "open-settings", "edit", "duplicate", "delete"],
  );
  assert.equal(withNote.every((command) => typeof command.category === "string"), true);

  await withNote.find((command) => command.id === "edit")?.run();
  assert.equal(h.opened[0]?.id, "n1");

  const withoutNote = buildPaletteCommands({
    noteActions: h.actions.table,
    globalCommands: global.table,
    activeNoteId: null,
  });
  assert.deepEqual(
    withoutNote.map((command) => command.id),
    ["new-note", "refresh-order", "open-settings"],
  );
});
