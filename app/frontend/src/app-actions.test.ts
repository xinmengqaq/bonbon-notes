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
import type { TargetSaveResult } from "./features/autosave/store.ts";
import { noteKey, targetOfNote } from "./shared/target.ts";
import type { Note, NoteTarget } from "./shared/types.ts";

function note(id: string, title = "一", path = `${title}.md`): Note {
  return {
    id,
    title,
    path,
    tags: [],
    body: "正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
  };
}

function actionHarness() {
  const opened: { note: Note; target: NoteTarget }[] = [];
  const duplicated: NoteTarget[] = [];
  const requested: NoteTarget[] = [];
  const failures: { title: string; failure: { code: number; message: string } }[] = [];
  let duplicateOutcome: Outcome<Note> = { ok: true, data: note("n1") };
  const first = note("n1", "一");
  const second = note("n2", "二");
  const byPath = new Map<string, Note>([
    [first.path, first],
    [second.path, second],
  ]);
  const actions = createNoteActions({
    api: {
      cache: { get: (path) => byPath.get(path) },
      duplicate: async (target) => {
        duplicated.push(target);
        return duplicateOutcome;
      },
    },
    form: {
      open: (value, target) => {
        opened.push({ note: value, target });
      },
    },
    reportFailure: (title, failure) => {
      failures.push({ title, failure: { code: failure.code, message: failure.message } });
    },
    requestDelete: (target) => {
      requested.push(target);
    },
  });
  return {
    actions,
    first,
    second,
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
  assert.equal(
    await h.actions.table.run("missing", { target: targetOfNote(h.first) }),
    false,
  );
  assert.deepEqual(h.opened, []);
  assert.deepEqual(h.duplicated, []);
  assert.deepEqual(h.requested, []);
  assert.deepEqual(h.failures, []);
});

test("编辑打开捕获目标的副本与目标快照；路径上已不是同 id 时不打开表单", async () => {
  const h = actionHarness();
  const target = targetOfNote(h.first);

  assert.equal(await h.actions.table.run("edit", { target }), true);
  assert.deepEqual(h.opened, [{ note: h.first, target }]);

  assert.equal(
    await h.actions.table.run("edit", {
      target: { id: "n1", path: "别的.md", baseMtime: 111 },
    }),
    true,
  );
  assert.equal(
    await h.actions.table.run("edit", {
      target: { id: "other", path: h.first.path, baseMtime: 111 },
    }),
    true,
  );
  assert.equal(h.opened.length, 1);
});

test("复制一份把捕获目标原样传下去；失败原样交给失败反馈（含 2008），成功不反馈", async () => {
  const h = actionHarness();
  const target = targetOfNote(h.first);
  const rollback = { ok: false as const, code: 2008, message: "回滚失败" };
  h.setDuplicateOutcome(rollback);

  await h.actions.table.run("duplicate", { target });
  assert.deepEqual(h.duplicated, [target]);
  assert.deepEqual(h.failures, [
    { title: "没能复制这一页", failure: { code: 2008, message: "回滚失败" } },
  ]);

  h.setDuplicateOutcome({ ok: true, data: note("n3", "三") });
  await h.actions.table.run("duplicate", { target });
  assert.deepEqual(h.duplicated, [target, target]);
  assert.equal(h.failures.length, 1);
});

test("删除动作只请求打开确认框并捕获目标，不直接调删除", async () => {
  const h = actionHarness();
  const target = targetOfNote(h.second);

  assert.equal(await h.actions.table.run("delete", { target }), true);
  assert.deepEqual(h.requested, [target]);
  assert.deepEqual(h.duplicated, []);
  assert.deepEqual(h.failures, []);
});

test("原生菜单打开失败走失败反馈；只分发 noteMenuAction 认得的协议值，后续动作仍用打开菜单时的旧目标", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const ran: { id: string; context: NoteActionContext }[] = [];
  const seenTargets: NoteTarget[] = [];
  const failures: { title: string; code: number }[] = [];
  const actions = {
    run: async (id: string, context: NoteActionContext) => {
      ran.push({ id, context });
      return true;
    },
  };
  const failureOutcome: Outcome<string> = { ok: false, code: 2008, message: "回滚失败" };
  await openNoteMenuAction(target, 10, 20, {
    api: {
      openNoteMenu: async (given) => {
        seenTargets.push(given);
        return failureOutcome;
      },
    },
    actions,
    reportFailure: (title, failure) => {
      failures.push({ title, code: failure.code });
    },
  });
  assert.deepEqual(failures, [{ title: "没能打开笔记菜单", code: 2008 }]);
  assert.deepEqual(ran, []);
  assert.deepEqual(seenTargets, [target]);

  for (const data of ["", "show"]) {
    await openNoteMenuAction(target, 10, 20, {
      api: { openNoteMenu: async () => ({ ok: true, data }) },
      actions,
      reportFailure: () => {
        failures.push({ title: "不该反馈", code: 0 });
      },
    });
  }
  assert.deepEqual(ran, []);
  assert.equal(failures.length, 1);

  await openNoteMenuAction(target, 10, 20, {
    api: { openNoteMenu: async () => ({ ok: true, data: "duplicate" }) },
    actions,
    reportFailure: () => {
      failures.push({ title: "不该反馈", code: 0 });
    },
  });
  assert.deepEqual(ran, [{ id: "duplicate", context: { target } }]);
  assert.equal(failures.length, 1);
});

function removeHarness(options: {
  outcome?: Outcome<unknown>;
  nextActive?: NoteTarget | null;
  resolveTarget?: (target: NoteTarget) => NoteTarget;
  flushTarget?: (key: string) => Promise<TargetSaveResult>;
  cancelTarget?: (target: { id: string; path: string }) => void;
} = {}) {
  const calls: string[] = [];
  const flushed: string[] = [];
  const failures: { title: string; code: number; message: string }[] = [];
  const outcome: Outcome<unknown> = options.outcome ?? { ok: true, data: null };
  const deps = {
    api: {
      remove: async (target: NoteTarget) => {
        calls.push(`remove:${target.id}:${target.path}:${target.baseMtime}`);
        return outcome;
      },
      ...(options.resolveTarget === undefined ? {} : { resolveTarget: options.resolveTarget }),
    },
    autosave: {
      flushTarget: async (key: string) => {
        flushed.push(key);
        return options.flushTarget === undefined ? { ok: true } : options.flushTarget(key);
      },
      forget: (key: string) => calls.push(`autosave.forget:${key}`),
    },
    editor: {
      forget: (ref: { id: string; path: string }) =>
        calls.push(`editor.forget:${noteKey(ref)}`),
    },
    ...(options.cancelTarget === undefined
      ? {}
      : { image: { cancelTarget: options.cancelTarget } }),
    workspace: {
      close: (key: string) => calls.push(`workspace.close:${key}`),
      get: () => {
        calls.push("workspace.get");
        return {
          tabs: [],
          active: options.nextActive ?? null,
        };
      },
    },
    leaveEditor: () => calls.push("leaveEditor"),
    prepareBody: (ref: { id: string; path: string }) =>
      calls.push(`prepareBody:${noteKey(ref)}`),
    reportFailure: (title: string, failure: { code: number; message: string }) => {
      calls.push(`reportFailure:${title}:${failure.code}`);
      failures.push({ title, code: failure.code, message: failure.message });
    },
  };
  return { deps, calls, flushed, failures };
}

test("删除失败只走失败反馈，不动草稿、页签与相邻页", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const h = removeHarness({
    outcome: { ok: false, code: 2008, message: "回滚失败" },
    nextActive: { id: "n2", path: "二.md", baseMtime: 222 },
  });

  await removeNote(target, h.deps);
  assert.deepEqual(h.calls, ["remove:n1:一.md:111", "reportFailure:没能删掉这一页:2008"]);
});

test("删除成功只清被删目标的自动保存与草稿、关对应页签，再准备相邻页正文", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const key = noteKey(target);
  const next: NoteTarget = { id: "n2", path: "二.md", baseMtime: 222 };
  const h = removeHarness({ nextActive: next });

  await removeNote(target, h.deps);
  assert.deepEqual(h.calls, [
    "remove:n1:一.md:111",
    `autosave.forget:${key}`,
    `editor.forget:${key}`,
    "leaveEditor",
    `workspace.close:${key}`,
    "workspace.get",
    `prepareBody:${noteKey(next)}`,
  ]);
});

test("删除成功取消该目标的未完成图片任务；回收失败不取消", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const cancelled: { id: string; path: string }[] = [];
  const success = removeHarness({
    nextActive: null,
    cancelTarget: (ref) => cancelled.push(ref),
  });

  await removeNote(target, success.deps);
  assert.deepEqual(cancelled, [{ id: "n1", path: "一.md" }]);

  const failed = removeHarness({
    outcome: { ok: false, code: 5002, message: "没法移进系统回收站，文件还在原处" },
    cancelTarget: (ref) => cancelled.push(ref),
  });
  await removeNote(target, failed.deps);
  assert.equal(cancelled.length, 1);
});

test("删除后没有相邻页时不准备正文", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const key = noteKey(target);
  const h = removeHarness({ nextActive: null });

  await removeNote(target, h.deps);
  assert.deepEqual(h.calls, [
    "remove:n1:一.md:111",
    `autosave.forget:${key}`,
    `editor.forget:${key}`,
    "leaveEditor",
    `workspace.close:${key}`,
    "workspace.get",
  ]);
});

test("删除确认快照经本地映射改名后，删除请求与清理都作用于新路径目标", async () => {
  const oldTarget: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const nextTarget: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  const h = removeHarness({
    nextActive: null,
    resolveTarget: (target) => (target.path === "一.md" ? nextTarget : target),
  });
  const nextKey = noteKey(nextTarget);

  await removeNote(oldTarget, h.deps);
  assert.deepEqual(h.calls, [
    "remove:n1:改名.md:222",
    `autosave.forget:${nextKey}`,
    `editor.forget:${nextKey}`,
    "leaveEditor",
    `workspace.close:${nextKey}`,
    "workspace.get",
  ]);
});

test("#4 删除前单篇保存失败时停止：不调 Delete、不清草稿与页签", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const h = removeHarness({
    flushTarget: async () => ({
      ok: false,
      code: 2004,
      message: "这篇笔记被别的程序改过，这次没有保存",
    }),
  });

  await removeNote(target, h.deps);

  assert.deepEqual(h.flushed, [noteKey(target)]);
  assert.deepEqual(h.calls, ["reportFailure:没能删掉这一页:2004"]);
  assert.equal(h.failures[0]?.message, "这篇笔记被别的程序改过，这次没有保存");
});

test("#4 删除前保存抛错按失败停止，不发删除请求", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const h = removeHarness({
    flushTarget: async () => {
      throw new Error("桥断了");
    },
  });

  await removeNote(target, h.deps);

  assert.deepEqual(h.flushed, [noteKey(target)]);
  assert.deepEqual(h.calls, ["reportFailure:没能删掉这一页:0"]);
});

test("#4 删除使用单篇保存确认后的最新目标版本", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const key = noteKey(target);
  const h = removeHarness({
    flushTarget: async () => ({
      ok: true,
      target: { id: "n1", path: "一.md", baseMtime: 222 },
    }),
  });

  await removeNote(target, h.deps);

  assert.deepEqual(h.flushed, [key]);
  assert.deepEqual(h.calls, [
    "remove:n1:一.md:222",
    `autosave.forget:${key}`,
    `editor.forget:${key}`,
    "leaveEditor",
    `workspace.close:${key}`,
    "workspace.get",
  ]);
});

test("#4 保存成功但回收失败：保留最新保存的目标与页面状态，允许重新删除", async () => {
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const key = noteKey(target);
  const h = removeHarness({
    flushTarget: async () => ({
      ok: true,
      target: { id: "n1", path: "一.md", baseMtime: 222 },
    }),
    outcome: { ok: false, code: 5002, message: "没法移进系统回收站，文件还在原处" },
  });

  await removeNote(target, h.deps);

  assert.deepEqual(h.flushed, [key]);
  assert.deepEqual(h.calls, ["remove:n1:一.md:222", "reportFailure:没能删掉这一页:5002"]);
  assert.equal(h.failures[0]?.message, "没法移进系统回收站，文件还在原处");
});

test("全局命令按登记顺序列出元数据，保存只作用当前篇，无当前页不出现保存命令", async () => {
  const calls: string[] = [];
  const global = createGlobalCommands({
    openCreate: () => calls.push("openCreate"),
    saveNow: (key) => calls.push(`saveNow:${key}`),
    refreshOrder: () => calls.push("refreshOrder"),
    openSettings: () => calls.push("openSettings"),
  });
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const context = { activeKey: noteKey(target), activeTarget: target };
  const emptyContext = { activeKey: null, activeTarget: null };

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
  assert.equal(await global.table.run("new-note", emptyContext), true);
  assert.equal(await global.table.run("save", emptyContext), true);
  assert.equal(await global.table.run("save", context), true);
  assert.equal(await global.table.run("refresh-order", context), true);
  assert.equal(await global.table.run("open-settings", context), true);
  assert.deepEqual(calls, [
    "openCreate",
    `saveNow:${noteKey(target)}`,
    "refreshOrder",
    "openSettings",
  ]);
});

test("命令面板命令由动作表元数据拼成：有当前目标时带笔记动作，无当前目标时不出现保存与笔记动作", async () => {
  const h = actionHarness();
  const global = createGlobalCommands({
    openCreate: () => {},
    saveNow: () => {},
    refreshOrder: () => {},
    openSettings: () => {},
  });
  const active = targetOfNote(h.first);

  const withNote = buildPaletteCommands({
    noteActions: h.actions.table,
    globalCommands: global.table,
    activeTarget: active,
  });
  assert.deepEqual(
    withNote.map((command) => command.id),
    ["new-note", "save", "refresh-order", "open-settings", "edit", "duplicate", "delete"],
  );
  assert.equal(withNote.every((command) => typeof command.category === "string"), true);

  await withNote.find((command) => command.id === "edit")?.run();
  assert.deepEqual(h.opened, [{ note: h.first, target: active }]);

  const withoutNote = buildPaletteCommands({
    noteActions: h.actions.table,
    globalCommands: global.table,
    activeTarget: null,
  });
  assert.deepEqual(
    withoutNote.map((command) => command.id),
    ["new-note", "refresh-order", "open-settings"],
  );
});
