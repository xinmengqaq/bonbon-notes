import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GLOBAL_COMMAND_IDS,
  NOTE_ACTION_IDS,
  applyCopySuccess,
  applyMoveSuccess,
  buildPaletteCommands,
  confirmDeleteSelection,
  createGlobalCommands,
  createNoteActions,
  duplicateNotes,
  inspectDeleteSelection,
  precheckTransfer,
  removeNote,
  removeNotes,
  removeTargets,
  renameFolderInline,
  runLibraryMenuAction,
  submitTransfer,
} from "./actions/index.ts";
import type {
  ConfirmDeleteDeps,
  InspectDeleteDeps,
  NoteActionContext,
  RemoveNotesDeps,
  RemoveTargetsDeps,
  RenameFolderDeps,
  TransferPlan,
  TransferPrecheckDeps,
  TransferSubmitDeps,
} from "./actions/index.ts";
import type { LibraryMenuActionId, LibraryMenuTarget } from "../features/library/menu.ts";
import { createSelectionStore, folderSelectionItem, noteSelectionItem } from "../features/library/selection.ts";
import type { SelectionItem } from "../features/library/selection.ts";
import type { Failed, Outcome } from "../shared/call.ts";
import type { TargetSaveResult } from "../features/autosave/store.ts";
import { folderDeleteMessageOf, messageOf } from "../shared/errors.ts";
import { noteKey, targetOfNote } from "../shared/target.ts";
import type {
  CopyItemsData,
  DeleteItemTarget,
  DeleteItemsData,
  DuplicateItemsData,
  InspectFolderData,
  ItemTarget,
  MovedItem,
  Note,
  NoteRef,
  NoteTarget,
  PrecheckItemsData,
} from "../shared/types.ts";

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
        if (value.body === undefined) throw new Error("expected loaded test note");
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
    { id: "duplicate", label: "复制", category: "当前笔记", keywords: ["副本", "复制"] },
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

test("复制把捕获目标原样传下去；失败原样交给失败反馈（含 2008），成功不反馈", async () => {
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

test("目录菜单动作按对象分发：笔记动作交回动作表，在文件夹中显示与打开工作区文件夹走只读入口并反馈失败", async () => {
  const target: NoteTarget = { id: "n1", path: "工作/一.md", baseMtime: 111 };
  const ran: { id: string; context: NoteActionContext }[] = [];
  const revealed: string[] = [];
  const clipboard: string[] = [];
  const failures: { title: string; failure: Failed }[] = [];
  const requestedDeletes: (readonly SelectionItem[])[] = [];
  const requestedCopies: (readonly SelectionItem[])[] = [];
  const requestedCuts: (readonly SelectionItem[])[] = [];
  const requestedPastes: string[] = [];
  const requestedCreateNotes: string[] = [];
  const requestedCreateFolders: string[] = [];
  let openedWorkspace = 0;
  let revealOutcome: Outcome<unknown> = { ok: true, data: null };
  let folderOutcome: Outcome<unknown> = { ok: true, data: null };
  let clipboardError: Error | null = null;
  const deps = {
    api: {
      revealItem: async (path: string) => {
        revealed.push(path);
        return revealOutcome;
      },
      openWorkspaceFolder: async () => {
        openedWorkspace += 1;
        return folderOutcome;
      },
    },
    actions: {
      run: async (id: string, context: NoteActionContext) => {
        ran.push({ id, context });
        return true;
      },
    },
    reportFailure: (title: string, failure: Failed) => {
      failures.push({ title, failure });
    },
    writeClipboard: async (text: string) => {
      if (clipboardError !== null) {
        throw clipboardError;
      }
      clipboard.push(text);
    },
    requestDeleteSelection: (items: readonly SelectionItem[]) => {
      requestedDeletes.push(items);
    },
    requestCopy: (items: readonly SelectionItem[]) => {
      requestedCopies.push(items);
    },
    requestCut: (items: readonly SelectionItem[]) => {
      requestedCuts.push(items);
    },
    requestPaste: (dest: string) => {
      requestedPastes.push(dest);
    },
    requestCreateNote: (dir: string) => {
      requestedCreateNotes.push(dir);
    },
    requestCreateFolder: (parent: string) => {
      requestedCreateFolders.push(parent);
    },
  };
  const noteContext: LibraryMenuTarget = { kind: "note", target };
  const folderContext: LibraryMenuTarget = { kind: "folder", path: "工作" };
  const blankContext: LibraryMenuTarget = { kind: "blank" };

  // 新建笔记/文件夹：右键文件夹 → 该文件夹内；右键空白 → 根目录；笔记与多选不猜目标。
  assert.equal(await runLibraryMenuAction("new-note", folderContext, deps), true);
  assert.equal(await runLibraryMenuAction("new-note", blankContext, deps), true);
  assert.equal(await runLibraryMenuAction("new-folder", folderContext, deps), true);
  assert.equal(await runLibraryMenuAction("new-folder", blankContext, deps), true);
  assert.equal(await runLibraryMenuAction("new-note", noteContext, deps), false);
  assert.equal(await runLibraryMenuAction("new-folder", noteContext, deps), false);
  assert.equal(
    await runLibraryMenuAction("new-note", { kind: "multi", items: [{ kind: "folder", path: "工作" }] }, deps),
    false,
  );
  assert.deepEqual(requestedCreateNotes, ["工作", ""]);
  assert.deepEqual(requestedCreateFolders, ["工作", ""]);

  assert.equal(await runLibraryMenuAction("edit", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("delete", noteContext, deps), true);
  assert.deepEqual(ran, [
    { id: "edit", context: { target } },
    { id: "delete", context: { target } },
  ]);

  // 复制只回传目标快照（不调笔记动作表/不写盘），文件夹、多选与空白同样走剪贴板；粘贴按右键对象定目标目录。
  assert.equal(await runLibraryMenuAction("copy", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("copy", folderContext, deps), true);
  assert.equal(
    await runLibraryMenuAction(
      "copy",
      { kind: "multi", items: [{ kind: "folder", path: "工作" }, { kind: "note", id: "n1", path: "根.md" }] },
      deps,
    ),
    true,
  );
  assert.equal(await runLibraryMenuAction("copy", blankContext, deps), false);
  assert.deepEqual(requestedCopies, [
    [noteSelectionItem(target)],
    [{ kind: "folder", path: "工作" }],
    [{ kind: "folder", path: "工作" }, { kind: "note", id: "n1", path: "根.md" }],
  ]);

  // 剪切只回传对象快照到会话剪贴板，空白不触发。
  assert.equal(await runLibraryMenuAction("cut", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("cut", folderContext, deps), true);
  assert.equal(
    await runLibraryMenuAction(
      "cut",
      { kind: "multi", items: [{ kind: "folder", path: "工作" }, { kind: "note", id: "n1", path: "根.md" }] },
      deps,
    ),
    true,
  );
  assert.equal(await runLibraryMenuAction("cut", blankContext, deps), false);
  assert.deepEqual(requestedCuts, [
    [noteSelectionItem(target)],
    [{ kind: "folder", path: "工作" }],
    [{ kind: "folder", path: "工作" }, { kind: "note", id: "n1", path: "根.md" }],
  ]);

  assert.equal(await runLibraryMenuAction("paste", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("paste", folderContext, deps), true);
  assert.equal(await runLibraryMenuAction("paste", blankContext, deps), true);
  assert.equal(
    await runLibraryMenuAction("paste", { kind: "blank", filtered: true }, deps),
    false,
  );
  assert.equal(
    await runLibraryMenuAction("paste", { kind: "multi", items: [noteSelectionItem(target)] }, deps),
    false,
  );
  assert.deepEqual(requestedPastes, ["工作", "工作", ""]);

  // 文件夹：笔记动作仍不触发；删除把单个文件夹交给根层；空白没有删除。
  assert.equal(await runLibraryMenuAction("edit", folderContext, deps), false);
  assert.equal(await runLibraryMenuAction("delete", blankContext, deps), false);
  assert.equal(ran.length, 2);
  assert.equal(await runLibraryMenuAction("delete", folderContext, deps), true);
  assert.deepEqual(requestedDeletes, [[{ kind: "folder", path: "工作" }]]);

  assert.equal(await runLibraryMenuAction("reveal", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("reveal", folderContext, deps), true);
  assert.equal(await runLibraryMenuAction("reveal", blankContext, deps), false);
  assert.deepEqual(revealed, ["工作/一.md", "工作"]);
  assert.deepEqual(failures, []);

  const missing: Failed = { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" };
  revealOutcome = missing;
  assert.equal(await runLibraryMenuAction("reveal", folderContext, deps), true);
  assert.deepEqual(failures, [{ title: "没能在文件夹中显示", failure: missing }]);

  assert.equal(await runLibraryMenuAction("open-workspace-folder", blankContext, deps), true);
  assert.equal(await runLibraryMenuAction("open-workspace-folder", noteContext, deps), false);
  assert.equal(openedWorkspace, 1);
  const openFailed: Failed = { ok: false, code: 9000, message: "系统打不开这个文件夹" };
  folderOutcome = openFailed;
  assert.equal(await runLibraryMenuAction("open-workspace-folder", blankContext, deps), true);
  assert.equal(openedWorkspace, 2);
  assert.deepEqual(failures, [
    { title: "没能在文件夹中显示", failure: missing },
    { title: "没能打开工作区文件夹", failure: openFailed },
  ]);

  // 未知动作 id 由菜单纯逻辑排除；执行层收到也不触发任何入口。
  assert.equal(
    await runLibraryMenuAction("missing" as LibraryMenuActionId, noteContext, deps),
    false,
  );
  assert.deepEqual(revealed, ["工作/一.md", "工作", "工作"]);
  assert.equal(openedWorkspace, 2);

  // 多选删除交给根层确认：仅笔记、仅文件夹与混合都触发；单对象与空白不触发。
  const multiNotes: LibraryMenuTarget = {
    kind: "multi",
    items: [
      { kind: "note", id: "n1", path: "工作/一.md" },
      { kind: "note", id: "n2", path: "根.md" },
    ],
  };
  const multiFolders: LibraryMenuTarget = {
    kind: "multi",
    items: [
      { kind: "folder", path: "工作" },
      { kind: "folder", path: "学习" },
    ],
  };
  const multiMixed: LibraryMenuTarget = {
    kind: "multi",
    items: [
      { kind: "folder", path: "工作" },
      { kind: "note", id: "n1", path: "工作/一.md" },
    ],
  };
  assert.equal(await runLibraryMenuAction("delete-many", noteContext, deps), false);
  assert.equal(await runLibraryMenuAction("delete-many", folderContext, deps), false);
  assert.equal(await runLibraryMenuAction("delete-many", blankContext, deps), false);
  assert.equal(await runLibraryMenuAction("delete-many", multiMixed, deps), true);
  assert.equal(await runLibraryMenuAction("delete-many", multiFolders, deps), true);
  assert.equal(await runLibraryMenuAction("delete-many", multiNotes, deps), true);
  assert.deepEqual(requestedDeletes, [
    [{ kind: "folder", path: "工作" }],
    multiMixed.items,
    multiFolders.items,
    multiNotes.items,
  ]);

  // 复制相对路径：单对象一条，多选多行，空白不复制。
  assert.equal(await runLibraryMenuAction("copy-relative-path", noteContext, deps), true);
  assert.equal(await runLibraryMenuAction("copy-relative-path", folderContext, deps), true);
  const multiContext: LibraryMenuTarget = {
    kind: "multi",
    items: [
      { kind: "folder", path: "工作" },
      { kind: "note", id: "n1", path: "工作/一.md" },
      { kind: "note", id: "n2", path: "根.md" },
    ],
  };
  assert.equal(await runLibraryMenuAction("copy-relative-path", multiContext, deps), true);
  assert.deepEqual(clipboard, [
    "工作/一.md",
    "工作",
    "工作\n工作/一.md\n根.md",
  ]);
  assert.equal(await runLibraryMenuAction("copy-relative-path", blankContext, deps), false);
  assert.equal(
    await runLibraryMenuAction(
      "copy-relative-path",
      { kind: "multi", items: [{ kind: "folder", path: "" }] },
      deps,
    ),
    false,
  );
  assert.equal(clipboard.length, 3);

  // 写剪贴板失败走统一失败反馈，不抛给调用方。
  clipboardError = new Error("剪贴板不可用");
  assert.equal(await runLibraryMenuAction("copy-relative-path", noteContext, deps), true);
  assert.deepEqual(failures.at(-1), {
    title: "没能复制相对路径",
    failure: { ok: false, code: 0, message: "出了点问题，请稍后再试" },
  });
  assert.equal(clipboard.length, 3);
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

function batchHarness(options: {
  outcome: Outcome<DeleteItemsData>;
  notes?: Note[];
  nextActive?: NoteTarget | null;
  resolveTarget?: (target: NoteTarget) => NoteTarget;
  flushTarget?: (key: string) => Promise<TargetSaveResult>;
  hasDraft?: (ref: NoteRef) => boolean;
  bodyOf?: (ref: NoteRef) => string;
  confirmed?: (ref: NoteRef) => Note | undefined;
  duringRequest?: () => void;
}) {
  const calls: string[] = [];
  const flushed: string[] = [];
  const deleteCalls: NoteTarget[][] = [];
  const failures: { title: string; code: number; message: string }[] = [];
  const added: Note[] = [];
  const conflicts: { target: NoteTarget; code: number; disk: Note | null }[] = [];
  const byKey = new Map((options.notes ?? []).map((note) => [noteKey(note), note]));
  const deps: RemoveNotesDeps = {
    api: {
      deleteItems: async (targets) => {
        deleteCalls.push(targets.map((target) => ({ ...target })));
        options.duringRequest?.();
        return options.outcome;
      },
      ...(options.resolveTarget === undefined ? {} : { resolveTarget: options.resolveTarget }),
      cache: {
        getTarget: (ref) => byKey.get(noteKey(ref)),
        add: (note) => {
          added.push(note);
          calls.push(`cache.add:${noteKey(note)}`);
        },
        ...(options.confirmed === undefined ? {} : { confirmed: options.confirmed }),
      },
    },
    autosave: {
      flushTarget: async (key) => {
        flushed.push(key);
        return options.flushTarget === undefined ? { ok: true } : options.flushTarget(key);
      },
      forget: (key) => calls.push(`autosave.forget:${key}`),
      reportConflict: (target, code = 2004, disk = null) => {
        conflicts.push({ target: { ...target }, code, disk });
        calls.push(`reportConflict:${noteKey(target)}:${code}`);
      },
    },
    editor: {
      forget: (ref) => calls.push(`editor.forget:${noteKey(ref)}`),
      ...(options.hasDraft === undefined ? {} : { hasDraft: options.hasDraft }),
      ...(options.bodyOf === undefined ? {} : { bodyOf: options.bodyOf }),
    },
    image: {
      cancelTarget: (ref) => calls.push(`image.cancelTarget:${noteKey(ref)}`),
      forgetPath: (path) => calls.push(`image.forgetPath:${path}`),
    },
    workspace: {
      close: (key) => calls.push(`workspace.close:${key}`),
      get: () => {
        calls.push("workspace.get");
        return { tabs: [], active: options.nextActive ?? null };
      },
    },
    leaveEditor: () => calls.push("leaveEditor"),
    prepareBody: (ref) => calls.push(`prepareBody:${noteKey(ref)}`),
    reportFailure: (title, failure) => {
      calls.push(`reportFailure:${title}:${failure.code}`);
      failures.push({ title, code: failure.code, message: failure.message });
    },
  };
  return { deps, calls, flushed, deleteCalls, failures, added, conflicts };
}

test("批量删除逐篇等待保存，用最新目标发一次 deleteItems，并按已删列表逐篇清理", async () => {
  const a = note("n1", "一", "工作/一.md");
  const b = note("n2", "二", "学习/二.md");
  const kept = note("n3", "三", "根.md");
  const updatedB: NoteTarget = { id: "n2", path: "学习/二.md", baseMtime: 222 };
  const next: NoteTarget = { id: "n3", path: "根.md", baseMtime: 333 };
  const h = batchHarness({
    notes: [a, b, kept],
    flushTarget: async (key) =>
      key === noteKey(b) ? { ok: true, target: updatedB } : { ok: true },
    outcome: {
      ok: true,
      data: {
        deleted: [
          { id: "n1", path: "工作/一.md" },
          { id: "n2", path: "学习/二.md" },
        ],
      },
    },
    nextActive: next,
  });

  const ok = await removeNotes([targetOfNote(a), targetOfNote(b)], h.deps);

  assert.equal(ok, true);
  assert.deepEqual(h.flushed, [noteKey(a), noteKey(b)]);
  assert.deepEqual(h.deleteCalls, [
    [
      { id: "n1", path: "工作/一.md", baseMtime: 111 },
      { id: "n2", path: "学习/二.md", baseMtime: 222 },
    ],
  ]);
  assert.deepEqual(h.calls, [
    `image.cancelTarget:${noteKey(a)}`,
    `autosave.forget:${noteKey(a)}`,
    `image.forgetPath:${a.path}`,
    `editor.forget:${noteKey(a)}`,
    "leaveEditor",
    `workspace.close:${noteKey(a)}`,
    "workspace.get",
    `prepareBody:${noteKey(next)}`,
    `image.cancelTarget:${noteKey(b)}`,
    `autosave.forget:${noteKey(b)}`,
    `image.forgetPath:${b.path}`,
    `editor.forget:${noteKey(b)}`,
    "leaveEditor",
    `workspace.close:${noteKey(b)}`,
    "workspace.get",
    `prepareBody:${noteKey(next)}`,
  ]);
  assert.deepEqual(h.failures, []);
});

test("批量删除只清理返回的已删列表，未列入的对象不动", async () => {
  const a = note("n1", "一", "一.md");
  const b = note("n2", "二", "二.md");
  const h = batchHarness({
    notes: [a, b],
    outcome: { ok: true, data: { deleted: [{ id: "n1", path: "一.md" }] } },
    nextActive: null,
  });

  const ok = await removeNotes([targetOfNote(a), targetOfNote(b)], h.deps);

  assert.equal(ok, true);
  assert.equal(h.deleteCalls[0]?.length, 2);
  assert.deepEqual(
    h.calls.filter((call) => call.includes(noteKey(b))),
    [],
  );
});

test("逐篇等待任一失败整体停下、不发 deleteItems，并指出是哪一篇（无标题按「没有标题」）", async () => {
  const a = note("n1", "周一会议", "工作/周一会议.md");
  const untitled = note("n2", "  ", "学习/无题.md");
  const c = note("n3", "三", "根.md");
  const flushFailure: TargetSaveResult = {
    ok: false,
    code: 2004,
    message: "这篇笔记被别的程序改过，这次没有保存",
  };
  const h = batchHarness({
    notes: [a, untitled, c],
    flushTarget: async (key) => (key === noteKey(a) ? { ok: true } : flushFailure),
    outcome: { ok: true, data: { deleted: [] } },
  });

  const ok = await removeNotes(
    [targetOfNote(a), targetOfNote(untitled), targetOfNote(c)],
    h.deps,
  );

  assert.equal(ok, false);
  assert.deepEqual(h.flushed, [noteKey(a), noteKey(untitled)]);
  assert.deepEqual(h.deleteCalls, []);
  assert.deepEqual(h.failures, [
    { title: "没能删除《没有标题》", code: 2004, message: flushFailure.message },
  ]);
  assert.deepEqual(h.calls, ["reportFailure:没能删除《没有标题》:2004"]);

  const titled = batchHarness({
    notes: [a],
    flushTarget: async () => flushFailure,
    outcome: { ok: true, data: { deleted: [] } },
  });
  assert.equal(await removeNotes([targetOfNote(a)], titled.deps), false);
  assert.deepEqual(titled.failures, [
    { title: "没能删除《周一会议》", code: 2004, message: flushFailure.message },
  ]);
});

test("批量删除在途期间新产生或变化的草稿按单篇同一规则保留，不清理这一篇", async () => {
  const a = note("n1", "一", "一.md");
  const b = note("n2", "二", "二.md");
  const c = note("n3", "三", "三.md");
  const drafts = new Map<string, { has: boolean; body: string }>([
    [noteKey(a), { has: true, body: "旧草稿" }],
    [noteKey(b), { has: false, body: "正文" }],
    [noteKey(c), { has: false, body: "正文" }],
  ]);
  const h = batchHarness({
    notes: [a, b, c],
    hasDraft: (ref) => drafts.get(noteKey(ref))?.has ?? false,
    bodyOf: (ref) => drafts.get(noteKey(ref))?.body ?? "",
    duringRequest: () => {
      drafts.set(noteKey(a), { has: true, body: "新草稿" });
      drafts.set(noteKey(b), { has: true, body: "迟来的新草稿" });
    },
    outcome: {
      ok: true,
      data: {
        deleted: [
          { id: "n1", path: "一.md" },
          { id: "n2", path: "二.md" },
          { id: "n3", path: "三.md" },
        ],
      },
    },
    nextActive: null,
  });

  const ok = await removeNotes(
    [targetOfNote(a), targetOfNote(b), targetOfNote(c)],
    h.deps,
  );

  assert.equal(ok, true);
  assert.deepEqual(h.added, [a, b]);
  assert.deepEqual(h.conflicts, [
    { target: targetOfNote(a), code: 1001, disk: null },
    { target: targetOfNote(b), code: 1001, disk: null },
  ]);
  for (const kept of [a, b]) {
    const key = noteKey(kept);
    assert.equal(h.calls.includes(`autosave.forget:${key}`), false);
    assert.equal(h.calls.includes(`editor.forget:${key}`), false);
    assert.equal(h.calls.includes(`workspace.close:${key}`), false);
  }
  const keyC = noteKey(c);
  assert.equal(h.calls.includes(`autosave.forget:${keyC}`), true);
  assert.equal(h.calls.includes(`editor.forget:${keyC}`), true);
  assert.equal(h.calls.includes(`workspace.close:${keyC}`), true);
});

test("批量删除失败（2007/2008/2004）不清理、不碰草稿，可由根层保留选择重试", async () => {
  const a = note("n1", "一", "一.md");
  const b = note("n2", "二", "二.md");
  const failures: [number, string][] = [
    [2007, "这次删除没有完成，所有文件都放回了原处，可以再试一次"],
    [2008, "这次删除没能全部恢复：一.md 没能放回原处，还在系统回收站里。请检查磁盘后再继续"],
    [2004, "有的笔记被别的程序改过，这次没有删除，可以再试一次"],
  ];
  for (const [code, message] of failures) {
    const h = batchHarness({ notes: [a, b], outcome: { ok: false, code, message } });

    const ok = await removeNotes([targetOfNote(a), targetOfNote(b)], h.deps);

    assert.equal(ok, false);
    assert.equal(h.deleteCalls.length, 1);
    assert.deepEqual(h.failures, [{ title: "没能删除选中的笔记", code, message }]);
    assert.deepEqual(h.calls, [`reportFailure:没能删除选中的笔记:${code}`]);
    assert.deepEqual(h.added, []);
  }
});

test("批量删除 dedupe 同一 id 同路径、保留同一 id 不同路径，并提交经本地映射解析的最新目标", async () => {
  const aOld = note("same", "旧", "旧.md");
  const b = note("same", "另一份", "另一份.md");
  const mapped: NoteTarget = { id: "same", path: "新.md", baseMtime: 444 };
  const h = batchHarness({
    notes: [aOld, b],
    resolveTarget: (target) => (target.path === "旧.md" ? mapped : target),
    flushTarget: async (key) =>
      key === noteKey(aOld)
        ? { ok: true, target: { id: "same", path: "旧.md", baseMtime: 333 } }
        : { ok: true },
    outcome: {
      ok: true,
      data: {
        deleted: [
          { id: "same", path: "新.md" },
          { id: "same", path: "另一份.md" },
        ],
      },
    },
    nextActive: null,
  });

  const ok = await removeNotes(
    [targetOfNote(aOld), targetOfNote(b), targetOfNote(aOld)],
    h.deps,
  );

  assert.equal(ok, true);
  assert.deepEqual(h.flushed, [noteKey(mapped), noteKey(b)]);
  assert.deepEqual(h.deleteCalls, [
    [mapped, { id: "same", path: "另一份.md", baseMtime: 111 }],
  ]);
});

test("批量删除空目标不发请求也不反馈", async () => {
  const h = batchHarness({ outcome: { ok: true, data: { deleted: [] } } });

  assert.equal(await removeNotes([], h.deps), false);
  assert.deepEqual(h.flushed, []);
  assert.deepEqual(h.deleteCalls, []);
  assert.deepEqual(h.calls, []);
});

test("全局命令按登记顺序列出元数据，保存与定位只作用当前篇，无当前页不触发", async () => {
  const calls: string[] = [];
  const global = createGlobalCommands({
    openCreate: () => calls.push("openCreate"),
    openCreateFolder: () => calls.push("openCreateFolder"),
    saveNow: (key) => calls.push(`saveNow:${key}`),
    refreshOrder: () => calls.push("refreshOrder"),
    locateActive: (target) =>
      calls.push(`locateActive:${target.id}:${target.path}:${target.baseMtime}`),
    openSettings: () => calls.push("openSettings"),
  });
  const target: NoteTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const context = { activeKey: noteKey(target), activeTarget: target };
  const emptyContext = { activeKey: null, activeTarget: null };

  assert.deepEqual([...GLOBAL_COMMAND_IDS], [
    "new-note",
    "new-folder",
    "save",
    "refresh-order",
    "locate-active",
    "open-settings",
  ]);
  assert.deepEqual(
    global.items.map((item) => item.id),
    ["new-note", "new-folder", "save", "refresh-order", "locate-active", "open-settings"],
  );
  assert.equal(await global.table.run("new-note", emptyContext), true);
  assert.equal(await global.table.run("new-folder", emptyContext), true);
  assert.equal(await global.table.run("save", emptyContext), true);
  assert.equal(await global.table.run("locate-active", emptyContext), true);
  assert.equal(await global.table.run("save", context), true);
  assert.equal(await global.table.run("refresh-order", context), true);
  assert.equal(await global.table.run("locate-active", context), true);
  assert.equal(await global.table.run("open-settings", context), true);
  assert.deepEqual(calls, [
    "openCreate",
    "openCreateFolder",
    `saveNow:${noteKey(target)}`,
    "refreshOrder",
    "locateActive:n1:一.md:111",
    "openSettings",
  ]);
});

test("命令面板命令由动作表元数据拼成：有当前目标时带定位与笔记动作，无当前目标时不出现保存、定位与笔记动作", async () => {
  const h = actionHarness();
  const located: NoteTarget[] = [];
  const global = createGlobalCommands({
    openCreate: () => {},
    openCreateFolder: () => {},
    saveNow: () => {},
    refreshOrder: () => {},
    locateActive: (target) => located.push(target),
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
    [
      "new-note",
      "new-folder",
      "save",
      "refresh-order",
      "locate-active",
      "open-settings",
      "edit",
      "duplicate",
      "delete",
    ],
  );
  assert.equal(withNote.every((command) => typeof command.category === "string"), true);

  await withNote.find((command) => command.id === "locate-active")?.run();
  assert.deepEqual(located, [active]);

  await withNote.find((command) => command.id === "edit")?.run();
  assert.deepEqual(h.opened, [{ note: h.first, target: active }]);

  const withoutNote = buildPaletteCommands({
    noteActions: h.actions.table,
    globalCommands: global.table,
    activeTarget: null,
  });
  assert.deepEqual(
    withoutNote.map((command) => command.id),
    ["new-note", "new-folder", "refresh-order", "open-settings"],
  );
});

test("目录菜单分发：复制/剪切写剪贴板（笔记/文件夹/多选，空白不触发）；粘贴按对象目标目录与筛选空白边界分发", async () => {
  const copied: (readonly SelectionItem[])[] = [];
  const cut: (readonly SelectionItem[])[] = [];
  const pasted: string[] = [];
  const deps = {
    api: {
      revealItem: async () => ({ ok: true as const, data: null }),
      openWorkspaceFolder: async () => ({ ok: true as const, data: null }),
    },
    actions: { run: async () => false },
    reportFailure: () => {},
    writeClipboard: async () => {},
    requestCopy: (items: readonly SelectionItem[]) => copied.push(items),
    requestCut: (items: readonly SelectionItem[]) => cut.push(items),
    requestPaste: (dest: string) => pasted.push(dest),
  };
  const noteA: SelectionItem = { kind: "note", id: "n1", path: "工作/一.md" };
  const noteB: SelectionItem = { kind: "note", id: "n2", path: "学习/二.md" };
  const folder: SelectionItem = { kind: "folder", path: "工作" };
  const single: LibraryMenuTarget = {
    kind: "note",
    target: { id: "n1", path: "工作/一.md", baseMtime: 111 },
  };
  const rootNote: LibraryMenuTarget = {
    kind: "note",
    target: { id: "n2", path: "根.md", baseMtime: 111 },
  };
  const folderContext: LibraryMenuTarget = { kind: "folder", path: "工作" };
  const blank: LibraryMenuTarget = { kind: "blank" };

  assert.equal(await runLibraryMenuAction("copy", single, deps), true);
  assert.equal(await runLibraryMenuAction("copy", folderContext, deps), true);
  assert.equal(
    await runLibraryMenuAction("copy", { kind: "multi", items: [noteA, folder] }, deps),
    true,
  );
  assert.equal(await runLibraryMenuAction("copy", blank, deps), false);
  assert.deepEqual(copied, [
    [{ kind: "note", id: "n1", path: "工作/一.md" }],
    [{ kind: "folder", path: "工作" }],
    [noteA, folder],
  ]);

  assert.equal(await runLibraryMenuAction("cut", single, deps), true);
  assert.equal(await runLibraryMenuAction("cut", folderContext, deps), true);
  assert.equal(
    await runLibraryMenuAction("cut", { kind: "multi", items: [noteA, folder] }, deps),
    true,
  );
  assert.equal(await runLibraryMenuAction("cut", blank, deps), false);
  assert.deepEqual(cut, [
    [{ kind: "note", id: "n1", path: "工作/一.md" }],
    [{ kind: "folder", path: "工作" }],
    [noteA, folder],
  ]);

  assert.equal(await runLibraryMenuAction("paste", single, deps), true);
  assert.equal(await runLibraryMenuAction("paste", rootNote, deps), true);
  assert.equal(await runLibraryMenuAction("paste", folderContext, deps), true);
  assert.equal(await runLibraryMenuAction("paste", blank, deps), true);
  assert.equal(
    await runLibraryMenuAction("paste", { kind: "blank", filtered: true }, deps),
    false,
  );
  assert.equal(
    await runLibraryMenuAction("paste", { kind: "multi", items: [noteA, noteB] }, deps),
    false,
  );
  assert.deepEqual(pasted, ["工作", "", "工作", ""]);

  // 没有接线回调时动作不触发。
  const bare = {
    api: deps.api,
    actions: deps.actions,
    reportFailure: deps.reportFailure,
    writeClipboard: deps.writeClipboard,
  };
  assert.equal(await runLibraryMenuAction("copy", single, bare), false);
  assert.equal(await runLibraryMenuAction("cut", single, bare), false);
  assert.equal(await runLibraryMenuAction("paste", folderContext, bare), false);
});

function editBatchHarness(
  options: {
    notes?: Note[];
    flushTarget?: (key: string) => Promise<TargetSaveResult>;
    resolveTarget?: (target: NoteTarget) => NoteTarget;
    confirmed?: (ref: NoteRef) => Note | undefined;
    duplicateOutcome?: Outcome<DuplicateItemsData>;
  } = {},
) {
  const flushed: string[] = [];
  const duplicateCalls: NoteTarget[][] = [];
  const failures: { title: string; code: number; message: string }[] = [];
  const byKey = new Map((options.notes ?? []).map((value) => [noteKey(value), value]));
  let duplicateOutcome: Outcome<DuplicateItemsData> = options.duplicateOutcome ?? {
    ok: true,
    data: { notes: [] },
  };
  const deps = {
    api: {
      duplicateItems: async (
        targets: readonly NoteTarget[],
      ): Promise<Outcome<DuplicateItemsData>> => {
        duplicateCalls.push(targets.map((target) => ({ ...target })));
        return duplicateOutcome;
      },
      ...(options.resolveTarget === undefined ? {} : { resolveTarget: options.resolveTarget }),
      cache: {
        getTarget: (ref: { id: string; path: string }) => byKey.get(noteKey(ref)),
        confirmed:
          options.confirmed ??
          ((ref: { id: string; path: string }) => byKey.get(noteKey(ref))),
      },
    },
    autosave: {
      flushTarget: async (key: string): Promise<TargetSaveResult> => {
        flushed.push(key);
        return options.flushTarget === undefined ? { ok: true } : options.flushTarget(key);
      },
    },
    reportFailure: (title: string, failure: { code: number; message: string }) => {
      failures.push({ title, code: failure.code, message: failure.message });
    },
  };
  return {
    deps,
    flushed,
    duplicateCalls,
    failures,
    setDuplicateOutcome(outcome: Outcome<DuplicateItemsData>) {
      duplicateOutcome = outcome;
    },
  };
}

test("批量复制：逐篇等待保存后一次 duplicateItems 用最新目标，成功不改选择也不清理", async () => {
  const a = note("n1", "一", "工作/一.md");
  const b = note("n2", "二", "工作/二.md");
  const h = editBatchHarness({
    notes: [a, b],
    resolveTarget: (target) => (target.id === "n2" ? { ...target, baseMtime: 333 } : target),
    duplicateOutcome: {
      ok: true,
      data: {
        notes: [
          note("copy-1", "一副本", "工作/一副本.md"),
          note("copy-2", "二副本", "工作/二副本.md"),
        ],
      },
    },
  });

  const ok = await duplicateNotes([targetOfNote(a), targetOfNote(b), targetOfNote(a)], h.deps);

  assert.equal(ok, true);
  assert.deepEqual(h.flushed, [noteKey(a), noteKey(b)]);
  assert.deepEqual(h.duplicateCalls, [
    [
      { id: "n1", path: "工作/一.md", baseMtime: 111 },
      { id: "n2", path: "工作/二.md", baseMtime: 333 },
    ],
  ]);
  assert.deepEqual(h.failures, []);
});

test("批量复制：等待保存失败指出哪一篇且不发请求；请求失败反馈「没能复制选中的笔记」", async () => {
  const a = note("n1", "周一会议", "工作/一.md");
  const failedFlush = editBatchHarness({
    notes: [a],
    flushTarget: async () => ({
      ok: false,
      code: 2004,
      message: "这篇笔记被别的程序改过，这次没有保存",
    }),
  });
  assert.equal(await duplicateNotes([targetOfNote(a)], failedFlush.deps), false);
  assert.deepEqual(failedFlush.duplicateCalls, []);
  assert.deepEqual(failedFlush.failures, [
    {
      title: "没能复制《周一会议》",
      code: 2004,
      message: "这篇笔记被别的程序改过，这次没有保存",
    },
  ]);

  const failedRequest = editBatchHarness({
    notes: [a],
    duplicateOutcome: {
      ok: false,
      code: 2007,
      message: "这次操作没有完成，所有文件都放回了原处，可以再试一次",
    },
  });
  assert.equal(await duplicateNotes([targetOfNote(a)], failedRequest.deps), false);
  assert.deepEqual(failedRequest.failures, [
    {
      title: "没能复制选中的笔记",
      code: 2007,
      message: "这次操作没有完成，所有文件都放回了原处，可以再试一次",
    },
  ]);

  const thrown = editBatchHarness({ notes: [a] });
  thrown.deps.api.duplicateItems = async () => {
    throw new Error("bridge gone");
  };
  assert.equal(await duplicateNotes([targetOfNote(a)], thrown.deps), false);
  assert.deepEqual(thrown.failures, [
    { title: "没能复制选中的笔记", code: 0, message: "出了点问题，请稍后再试" },
  ]);

  const empty = editBatchHarness({ notes: [a] });
  assert.equal(await duplicateNotes([], empty.deps), false);
  assert.deepEqual(empty.flushed, []);
  assert.deepEqual(empty.duplicateCalls, []);
  assert.deepEqual(empty.failures, []);
});

test("目录菜单分发：筛选结果空白不新建；普通空白与文件夹新建到明确目标；缺少接线不触发", async () => {
  const notes: string[] = [];
  const folders: string[] = [];
  const deps = {
    api: {
      revealItem: async () => ({ ok: true as const, data: null }),
      openWorkspaceFolder: async () => ({ ok: true as const, data: null }),
    },
    actions: { run: async () => false },
    reportFailure: () => {},
    writeClipboard: async () => {},
    requestCreateNote: (dir: string) => notes.push(dir),
    requestCreateFolder: (parent: string) => folders.push(parent),
  };
  assert.equal(
    await runLibraryMenuAction("new-note", { kind: "blank", filtered: true }, deps),
    false,
  );
  assert.equal(
    await runLibraryMenuAction("new-folder", { kind: "blank", filtered: true }, deps),
    false,
  );
  assert.equal(await runLibraryMenuAction("new-note", { kind: "blank" }, deps), true);
  assert.equal(await runLibraryMenuAction("new-folder", { kind: "folder", path: "工作" }, deps), true);
  assert.deepEqual(notes, [""]);
  assert.deepEqual(folders, ["工作"]);
});

function folderDeleteHarness(
  options: {
    notes?: Note[];
    flushTarget?: (key: string) => Promise<TargetSaveResult>;
    deleteItems?: (
      targets: readonly DeleteItemTarget[],
    ) => Promise<Outcome<DeleteItemsData>>;
    resolveTarget?: (target: NoteTarget) => NoteTarget;
    hasDraft?: (ref: NoteRef) => boolean;
    bodyOf?: (ref: NoteRef) => string;
    confirmed?: (ref: NoteRef) => Note | undefined;
  } = {},
) {
  const calls: string[] = [];
  const flushed: string[] = [];
  const deleteCalls: DeleteItemTarget[][] = [];
  const failures: { title: string; code: number; message: string }[] = [];
  const added: Note[] = [];
  const conflicts: { target: NoteTarget; code: number; disk: Note | null }[] = [];
  const notes = options.notes ?? [];
  const byKey = new Map(notes.map((value) => [noteKey(value), value]));
  const deps: RemoveTargetsDeps = {
    api: {
      deleteItems: async (targets) => {
        deleteCalls.push(targets.map((target) => ({ ...target })));
        if (options.deleteItems !== undefined) {
          return options.deleteItems(targets);
        }
        return {
          ok: true,
          data: {
            deleted: targets.map((target) =>
              target.kind === "folder"
                ? { id: "", path: target.path, kind: "folder" as const }
                : { id: target.id!, path: target.path },
            ),
          },
        };
      },
      ...(options.resolveTarget === undefined ? {} : { resolveTarget: options.resolveTarget }),
      cache: {
        getTarget: (ref) => byKey.get(noteKey(ref)),
        add: (value) => {
          added.push(value);
          calls.push(`cache.add:${noteKey(value)}`);
        },
        all: () => notes,
        ...(options.confirmed === undefined ? {} : { confirmed: options.confirmed }),
      },
    },
    autosave: {
      flushTarget: async (key) => {
        flushed.push(key);
        return options.flushTarget === undefined ? { ok: true } : options.flushTarget(key);
      },
      forget: (key) => calls.push(`autosave.forget:${key}`),
      reportConflict: (target, code = 2004, disk = null) => {
        conflicts.push({ target: { ...target }, code, disk });
        calls.push(`reportConflict:${noteKey(target)}:${code}`);
      },
    },
    editor: {
      forget: (ref) => calls.push(`editor.forget:${noteKey(ref)}`),
      ...(options.hasDraft === undefined ? {} : { hasDraft: options.hasDraft }),
      ...(options.bodyOf === undefined ? {} : { bodyOf: options.bodyOf }),
    },
    image: {
      cancelTarget: (ref) => calls.push(`image.cancelTarget:${noteKey(ref)}`),
      forgetPath: (path) => calls.push(`image.forgetPath:${path}`),
    },
    workspace: {
      close: (key) => calls.push(`workspace.close:${key}`),
      get: () => {
        calls.push("workspace.get");
        return { tabs: [], active: null };
      },
    },
    leaveEditor: () => calls.push("leaveEditor"),
    prepareBody: (ref) => calls.push(`prepareBody:${noteKey(ref)}`),
    reportFailure: (title, failure) => {
      calls.push(`reportFailure:${title}:${failure.code}`);
      failures.push({ title, code: failure.code, message: failure.message });
    },
  };
  return { deps, calls, flushed, deleteCalls, failures, added, conflicts };
}

test("删除前检查：父子归并只看最上层文件夹，InspectFolder 取三类数量与指纹，夹外笔记保目标，夹内笔记不单列", async () => {
  const inner = note("n1", "周一", "工作/周一.md");
  const backup = note("n2", "说明", "工作备份/说明.md");
  const loose = note("n3", "根", "根.md");
  const byKey = new Map([inner, backup, loose].map((value) => [noteKey(value), value] as const));
  const inspected: string[] = [];
  const deps: InspectDeleteDeps = {
    api: {
      inspectFolder: async (path) => {
        inspected.push(path);
        return path === "工作"
          ? { ok: true, data: { notes: 2, otherFiles: 1, subfolders: 1, fingerprint: "fp-work" } }
          : { ok: true, data: { notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "fp-backup" } };
      },
      cache: { getTarget: (ref) => byKey.get(noteKey(ref)) },
    },
  };
  const items = [
    folderSelectionItem("工作"),
    folderSelectionItem("工作/会议"),
    noteSelectionItem(inner),
    folderSelectionItem("工作备份"),
    noteSelectionItem(backup),
    noteSelectionItem(loose),
  ];
  const result = await inspectDeleteSelection(items, deps);
  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("expected inspect ok");
  }
  assert.deepEqual(inspected, ["工作", "工作备份"]);
  assert.deepEqual(result.plan.selection, items);
  assert.deepEqual(result.plan.folders, [
    { path: "工作", notes: 2, otherFiles: 1, subfolders: 1, fingerprint: "fp-work" },
    { path: "工作备份", notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "fp-backup" },
  ]);
  assert.deepEqual(result.plan.notes, [targetOfNote(loose)]);
});

test("删除前检查失败：夹外笔记消失返回 1001 文案，文件夹检查 1006 原样交回并带单文件夹标题", async () => {
  const missing = await inspectDeleteSelection(
    [folderSelectionItem("工作"), noteSelectionItem({ id: "n1", path: "根.md" })],
    {
      api: {
        inspectFolder: async () => ({
          ok: true,
          data: { notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "fp" },
        }),
        cache: { getTarget: () => undefined },
      },
    },
  );
  assert.equal(missing.ok, false);
  if (missing.ok) {
    throw new Error("expected missing note failure");
  }
  assert.equal(missing.title, "没能删除选中的对象");
  assert.equal(missing.failure.code, 1001);
  assert.equal(missing.failure.message, folderDeleteMessageOf(1001));

  const blocked: Failed = { ok: false, code: 1006, message: messageOf(1006) };
  const folderOnly = await inspectDeleteSelection([folderSelectionItem("工作")], {
    api: {
      inspectFolder: async () => blocked,
      cache: { getTarget: () => undefined },
    },
  });
  assert.deepEqual(folderOnly, {
    ok: false,
    title: "没能删除「工作」",
    failure: blocked,
  });
  assert.doesNotMatch(blocked.message, /错误码|异常|\d{4}/);
});

test("文件夹删除提交：先逐篇等待夹内与夹外受影响笔记保存，一次提交文件夹(带指纹先行)与夹外笔记，成功后清理夹内与夹外笔记", async () => {
  const innerA = note("n1", "周一", "工作/周一.md");
  const innerB = note("n2", "周二", "工作/会议/周二.md");
  const sibling = note("n3", "说明", "工作备份/说明.md");
  const loose = note("n4", "根", "根.md");
  const h = folderDeleteHarness({ notes: [innerA, innerB, sibling, loose] });

  const result = await removeTargets(
    { folders: [{ path: "工作", fingerprint: "fp-work" }], notes: [targetOfNote(loose)] },
    h.deps,
  );

  assert.equal(result.ok, true);
  if (!result.ok) {
    throw new Error("expected remove ok");
  }
  assert.deepEqual(h.flushed, [noteKey(loose), noteKey(innerA), noteKey(innerB)]);
  assert.deepEqual(h.deleteCalls, [
    [
      { kind: "folder", path: "工作", fingerprint: "fp-work" },
      { id: "n4", path: "根.md", baseMtime: 111 },
    ],
  ]);
  assert.deepEqual(result.deleted, [
    { id: "", path: "工作", kind: "folder" },
    { id: "n4", path: "根.md" },
  ]);
  assert.equal(h.flushed.includes(noteKey(sibling)), false);
  assert.equal(h.calls.includes(`editor.forget:${noteKey(sibling)}`), false);
  assert.deepEqual(
    h.calls.filter((call) => call.startsWith("editor.forget:")),
    [
      `editor.forget:${noteKey(innerA)}`,
      `editor.forget:${noteKey(innerB)}`,
      `editor.forget:${noteKey(loose)}`,
    ],
  );
});

test("文件夹删除：夹内笔记保存失败整体停下，不发 deleteItems；失败（2007/2008/1006）不清理、不碰草稿与页签", async () => {
  const inner = note("n1", "周一会议", "工作/周一.md");
  const flushFailure: TargetSaveResult = {
    ok: false,
    code: 2004,
    message: "这篇笔记被别的程序改过，这次没有保存",
  };
  const flushHarness = folderDeleteHarness({
    notes: [inner],
    flushTarget: async () => flushFailure,
  });
  const flushed = await removeTargets(
    { folders: [{ path: "工作", fingerprint: "fp" }], notes: [] },
    flushHarness.deps,
  );
  assert.deepEqual(flushed, {
    ok: false,
    failure: {
      stage: "flush",
      resolved: targetOfNote(inner),
      code: 2004,
      message: flushFailure.message,
    },
  });
  assert.deepEqual(flushHarness.flushed, [noteKey(inner)]);
  assert.deepEqual(flushHarness.deleteCalls, []);
  assert.equal(
    flushHarness.calls.some(
      (call) => call.includes("editor.forget:") || call.startsWith("cache.add:"),
    ),
    false,
  );

  const failures: [number, string][] = [
    [2007, "这次删除没有完成，所有文件都放回了原处，可以再试一次"],
    [2008, "这次删除没能全部恢复：工作/周一.md 没能放回原处，还在系统回收站里。请检查磁盘后再继续"],
    [1006, messageOf(1006)],
  ];
  for (const [code, message] of failures) {
    const blocked = folderDeleteHarness({
      notes: [inner],
      deleteItems: async () => ({ ok: false, code, message }),
    });
    const result = await removeTargets(
      { folders: [{ path: "工作", fingerprint: "fp" }], notes: [] },
      blocked.deps,
    );
    assert.deepEqual(result, {
      ok: false,
      failure: { stage: "submit", outcome: { ok: false, code, message } },
    });
    assert.equal(
      blocked.calls.some(
        (call) =>
          call.includes("editor.forget:") ||
          call.includes("autosave.forget:") ||
          call.includes("image.cancelTarget:") ||
          call.startsWith("cache.add:"),
      ),
      false,
    );
  }
});

test("2004 指纹变化后重新 InspectFolder 展示新范围；再次确认携带新指纹提交", async () => {
  const inner = note("n1", "周一", "工作/周一.md");
  const inspected: string[] = [];
  const responses = [
    { notes: 1, otherFiles: 0, subfolders: 0, fingerprint: "fp-1" },
    { notes: 2, otherFiles: 1, subfolders: 0, fingerprint: "fp-2" },
  ];
  let inspectIndex = 0;
  const inspectFolder = async (path: string): Promise<Outcome<InspectFolderData>> => {
    inspected.push(path);
    const data = responses[Math.min(inspectIndex, responses.length - 1)]!;
    inspectIndex += 1;
    return { ok: true, data };
  };
  const byKey = new Map([[noteKey(inner), inner] as const]);
  const inspectDeps: InspectDeleteDeps = {
    api: { inspectFolder, cache: { getTarget: (ref) => byKey.get(noteKey(ref)) } },
  };
  const initial = await inspectDeleteSelection([folderSelectionItem("工作")], inspectDeps);
  assert.equal(initial.ok, true);
  if (!initial.ok) {
    throw new Error("expected initial plan");
  }
  assert.equal(initial.plan.folders[0]!.fingerprint, "fp-1");
  assert.deepEqual(inspected, ["工作"]);

  let deletes = 0;
  const h = folderDeleteHarness({
    notes: [inner],
    deleteItems: async () => {
      deletes += 1;
      return deletes === 1
        ? { ok: false, code: 2004, message: "确认后有内容发生变化" }
        : { ok: true, data: { deleted: [{ id: "", path: "工作", kind: "folder" }] } };
    },
  });
  const confirmDeps: ConfirmDeleteDeps = {
    ...h.deps,
    inspect: inspectDeps.api,
  };

  const changed = await confirmDeleteSelection(initial.plan, confirmDeps);
  assert.equal(changed.kind, "changed");
  if (changed.kind !== "changed") {
    throw new Error("expected changed plan");
  }
  assert.deepEqual(inspected, ["工作", "工作"]);
  assert.deepEqual(changed.plan.folders, [
    { path: "工作", notes: 2, otherFiles: 1, subfolders: 0, fingerprint: "fp-2" },
  ]);
  assert.deepEqual(changed.plan.notes, []);
  assert.deepEqual(h.deleteCalls, [
    [{ kind: "folder", path: "工作", fingerprint: "fp-1" }],
  ]);
  assert.deepEqual(h.failures, []);
  assert.equal(
    h.calls.some((call) => call.startsWith("reportFailure:")),
    false,
  );

  const deleted = await confirmDeleteSelection(changed.plan, confirmDeps);
  assert.equal(deleted.kind, "deleted");
  assert.deepEqual(h.deleteCalls, [
    [{ kind: "folder", path: "工作", fingerprint: "fp-1" }],
    [{ kind: "folder", path: "工作", fingerprint: "fp-2" }],
  ]);
});

test("2004 重取前后选择或会话变化返回 stale 不弹旧范围；重新取数时目标消失或检查失败按失败停下", async () => {
  const inner = note("n1", "周一", "工作/周一.md");
  const byKey = new Map([[noteKey(inner), inner] as const]);
  const cache = { getTarget: (ref: NoteRef) => byKey.get(noteKey(ref)) };

  let current = true;
  let staleInspects = 0;
  const staleInspectFolder = async (): Promise<Outcome<InspectFolderData>> => {
    staleInspects += 1;
    return {
      ok: true,
      data: { notes: 1, otherFiles: 0, subfolders: 0, fingerprint: `fp-${staleInspects}` },
    };
  };
  const staleInspectDeps: InspectDeleteDeps = {
    api: { inspectFolder: staleInspectFolder, cache },
  };
  const staleInitial = await inspectDeleteSelection([folderSelectionItem("工作")], staleInspectDeps);
  assert.equal(staleInitial.ok, true);
  if (!staleInitial.ok) {
    throw new Error("expected plan");
  }
  const staleHarness = folderDeleteHarness({
    notes: [inner],
    deleteItems: async () => {
      current = false;
      return { ok: false, code: 2004, message: "changed" };
    },
  });
  const stale = await confirmDeleteSelection(staleInitial.plan, {
    ...staleHarness.deps,
    inspect: staleInspectDeps.api,
    isStillCurrent: () => current,
  });
  assert.deepEqual(stale, { kind: "stale" });
  assert.equal(staleInspects, 1);
  assert.equal(staleHarness.deleteCalls.length, 1);
  assert.equal(
    staleHarness.calls.some((call) => call.startsWith("reportFailure:")),
    false,
  );

  const blockedFailure: Failed = { ok: false, code: 1006, message: messageOf(1006) };
  let inspectCalls = 0;
  const failingInspectFolder = async (): Promise<Outcome<InspectFolderData>> => {
    inspectCalls += 1;
    return inspectCalls === 1
      ? { ok: true, data: { notes: 1, otherFiles: 0, subfolders: 0, fingerprint: "fp-initial" } }
      : blockedFailure;
  };
  const failingInspectDeps: InspectDeleteDeps = {
    api: { inspectFolder: failingInspectFolder, cache },
  };
  const failingInitial = await inspectDeleteSelection(
    [folderSelectionItem("工作")],
    failingInspectDeps,
  );
  assert.equal(failingInitial.ok, true);
  if (!failingInitial.ok) {
    throw new Error("expected plan");
  }
  const failingHarness = folderDeleteHarness({
    notes: [inner],
    deleteItems: async () => ({ ok: false, code: 2004, message: "changed" }),
  });
  const failed = await confirmDeleteSelection(failingInitial.plan, {
    ...failingHarness.deps,
    inspect: failingInspectDeps.api,
  });
  assert.deepEqual(failed, {
    kind: "failed",
    title: "没能删除「工作」",
    failure: blockedFailure,
  });
  assert.equal(failingHarness.deleteCalls.length, 1);

  // 夹外笔记在重取时已从副本消失：按 1001 停下，不返回新确认范围。
  const loose = note("n9", "根", "根.md");
  const looseKey = noteKey(loose);
  let loosePresent = true;
  const looseCache = {
    getTarget: (ref: NoteRef) =>
      loosePresent && noteKey(ref) === looseKey ? loose : undefined,
  };
  const missingInspectFolder = async (): Promise<Outcome<InspectFolderData>> => ({
    ok: true,
    data: { notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "fp-folder" },
  });
  const missingInspectDeps: InspectDeleteDeps = {
    api: { inspectFolder: missingInspectFolder, cache: looseCache },
  };
  const missingInitial = await inspectDeleteSelection(
    [folderSelectionItem("工作"), noteSelectionItem(loose)],
    missingInspectDeps,
  );
  assert.equal(missingInitial.ok, true);
  if (!missingInitial.ok) {
    throw new Error("expected plan");
  }
  const missingHarness = folderDeleteHarness({
    notes: [inner],
    deleteItems: async () => {
      loosePresent = false;
      return { ok: false, code: 2004, message: "changed" };
    },
  });
  const missingOutcome = await confirmDeleteSelection(missingInitial.plan, {
    ...missingHarness.deps,
    inspect: missingInspectDeps.api,
  });
  assert.deepEqual(missingOutcome, {
    kind: "failed",
    title: "没能删除选中的对象",
    failure: { ok: false, code: 1001, message: folderDeleteMessageOf(1001) },
  });
});

test("检查阶段只读：取消或 Esc 不提交删除、不改选择，检查只取数量与指纹", async () => {
  const selection = createSelectionStore();
  const folder = folderSelectionItem("工作");
  selection.click(folder, [folder]);
  const before = selection.get();
  const inspected: string[] = [];
  const result = await inspectDeleteSelection([folder], {
    api: {
      inspectFolder: async (path) => {
        inspected.push(path);
        return {
          ok: true,
          data: { notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "fp-empty" },
        };
      },
      cache: { getTarget: () => undefined },
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(inspected, ["工作"]);
  // 确认前只有只读检查；没有写请求，选择与焦点保持原样。
  assert.deepEqual(selection.get(), before);
});


test("目录菜单移动/复制/重命名分发：单对象与多选传快照，空白与非文件夹重命名不动作", async () => {
  const transfers: { op: string; items: SelectionItem[] }[] = [];
  const renames: string[] = [];
  const ran: string[] = [];
  const deps = {
    api: {
      revealItem: async () => ({ ok: true as const, data: null }),
      openWorkspaceFolder: async () => ({ ok: true as const, data: null }),
    },
    actions: {
      run: async (id: string) => {
        ran.push(id);
        return true;
      },
    },
    reportFailure: () => {},
    writeClipboard: () => {},
    requestTransfer: (op: "move" | "copy", items: readonly SelectionItem[]) => {
      transfers.push({ op, items: [...items] });
    },
    requestFolderRename: (path: string) => {
      renames.push(path);
    },
  };
  const target: NoteTarget = { id: "n1", path: "工作/会议/周一.md", baseMtime: 111 };
  assert.equal(await runLibraryMenuAction("move-to", { kind: "note", target }, deps), true);
  assert.equal(await runLibraryMenuAction("copy-to", { kind: "folder", path: "工作" }, deps), true);
  const multi: SelectionItem[] = [
    folderSelectionItem("工作"),
    noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" }),
  ];
  assert.equal(await runLibraryMenuAction("move-to", { kind: "multi", items: multi }, deps), true);
  assert.equal(await runLibraryMenuAction("rename", { kind: "folder", path: "工作" }, deps), true);
  assert.deepEqual(transfers, [
    { op: "move", items: [noteSelectionItem(target)] },
    { op: "copy", items: [folderSelectionItem("工作")] },
    { op: "move", items: multi },
  ]);
  assert.deepEqual(renames, ["工作"]);
  assert.deepEqual(ran, []);

  assert.equal(await runLibraryMenuAction("move-to", { kind: "blank" }, deps), false);
  assert.equal(await runLibraryMenuAction("copy-to", { kind: "blank", filtered: true }, deps), false);
  assert.equal(await runLibraryMenuAction("rename", { kind: "note", target }, deps), false);
  assert.equal(
    await runLibraryMenuAction("move-to", { kind: "multi", items: [] }, deps),
    false,
  );
});

function precheckEntry(overrides: Partial<PrecheckItemsData["items"][number]> & {
  kind: "note" | "folder";
  path: string;
  target: string;
  notes: number;
}): PrecheckItemsData["items"][number] {
  return overrides as PrecheckItemsData["items"][number];
}

test("预检把归并后的选择送去只读预检，返回冲突/引用阻止或可确认计划；缺失与过期安全停下", async () => {
  const folder = folderSelectionItem("工作");
  const inner = noteSelectionItem({ id: "in", path: "工作/内.md" });
  const out = noteSelectionItem({ id: "out", path: "外部.md" });
  const cacheNote = note("out", "外", "外部.md");
  const sent: ItemTarget[][] = [];
  let response: Outcome<PrecheckItemsData> = {
    ok: true,
    data: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作",
          notes: 1,
          fingerprint: "fp-work",
        }),
      ],
    },
  };
  let current = true;
  const deps: TransferPrecheckDeps = {
    api: {
      precheckItems: async (_op, _dest, targets) => {
        sent.push([...targets]);
        return response;
      },
      cache: {
        getTarget: (ref) =>
          ref.path === cacheNote.path && ref.id === cacheNote.id ? cacheNote : undefined,
      },
    },
    isStillCurrent: () => current,
  };
  const ready = await precheckTransfer("move", "归档", [folder, inner, out], "sig-1", deps);
  assert.equal(ready.kind, "ready");
  assert.deepEqual(sent[0], [
    { kind: "folder", path: "工作" },
    { id: "out", path: "外部.md", baseMtime: 111 },
  ]);
  if (ready.kind === "ready") {
    assert.equal(ready.plan.signature, "sig-1");
    assert.equal(ready.plan.dest, "归档");
    assert.deepEqual(ready.plan.precheck.items[0]?.fingerprint, "fp-work");
  }

  // 同名冲突阻止：列出目标路径且不给确认计划。
  response = {
    ok: true,
    data: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作",
          notes: 1,
          fingerprint: "fp",
          conflict: true,
        }),
      ],
      conflicts: ["归档/工作"],
    },
  };
  const conflict = await precheckTransfer("move", "归档", [folder], "sig", deps);
  assert.equal(conflict.kind, "failed");
  if (conflict.kind === "failed") {
    assert.equal(conflict.failure.code, 1005);
    assert.match(conflict.failure.message, /归档\/工作/);
    assert.match(conflict.failure.message, /这次没有移动/);
  }

  // 无法重定位与外部引用方分别阻止并带出路径。
  response = {
    ok: true,
    data: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作",
          notes: 1,
          fingerprint: "fp",
          unresolved: ["工作/内.md"],
        }),
      ],
      referencedBy: ["其他.md"],
    },
  };
  const refs = await precheckTransfer("move", "归档", [folder], "sig", deps);
  assert.equal(refs.kind, "failed");
  if (refs.kind === "failed") {
    assert.equal(refs.failure.code, 1007);
    assert.match(refs.failure.message, /工作\/内\.md/);
    assert.match(refs.failure.message, /其他\.md/);
  }

  // 移动全部 noop：无需写盘。
  response = {
    ok: true,
    data: {
      items: [
        precheckEntry({
          kind: "note",
          id: "out",
          path: "外部.md",
          target: "外部.md",
          notes: 1,
          noop: true,
        }),
      ],
    },
  };
  const noop = await precheckTransfer("move", "", [out], "sig", deps);
  assert.deepEqual(noop, { kind: "noop", dest: "" });

  // 请求期间选择/会话变化：迟到的预检结果丢弃。
  response = {
    ok: true,
    data: {
      items: [
        precheckEntry({
          kind: "note",
          id: "out",
          path: "外部.md",
          target: "归档/外部.md",
          notes: 1,
        }),
      ],
    },
  };
  const staleDeps: TransferPrecheckDeps = {
    api: {
      precheckItems: async () => {
        current = false;
        return response;
      },
      cache: deps.api.cache,
    },
    isStillCurrent: () => current,
  };
  assert.deepEqual(await precheckTransfer("copy", "归档", [out], "sig", staleDeps), {
    kind: "stale",
  });

  // 选中笔记已不在副本：直接 1001，不发预检。
  let called = 0;
  const missing = await precheckTransfer("move", "归档", [out], "sig", {
    api: {
      precheckItems: async () => {
        called += 1;
        return response;
      },
      cache: { getTarget: () => undefined },
    },
    isStillCurrent: () => true,
  });
  assert.equal(called, 0);
  assert.equal(missing.kind, "failed");
  if (missing.kind === "failed") {
    assert.equal(missing.failure.code, 1001);
  }
});

test("提交前逐篇等待受影响笔记保存：文件夹内笔记与选中笔记都等待，失败指出篇名且不发请求", async () => {
  const inner = note("in", "内", "工作/内.md");
  const out = { ...note("out", "外", "外部.md"), mtime: 111 };
  const other = note("u", "别的", "其他/x.md");
  const plan: TransferPlan = {
    op: "move",
    dest: "归档",
    signature: "sig",
    selection: [folderSelectionItem("工作"), noteSelectionItem(out)],
    precheck: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作",
          notes: 1,
          fingerprint: "fp-work",
        }),
        precheckEntry({
          kind: "note",
          id: "out",
          path: "外部.md",
          target: "归档/外部.md",
          notes: 1,
        }),
      ],
    },
  };
  const flushed: string[] = [];
  const sent: { dest: string; items: ItemTarget[] }[] = [];
  const moved: MovedItem[] = [
    { kind: "folder", from: "工作", to: "归档/工作" },
    {
      kind: "note",
      id: "in",
      from: "工作/内.md",
      to: "归档/工作/内.md",
      note: { ...inner, path: "归档/工作/内.md", mtime: 555 },
    },
    {
      kind: "note",
      id: "out",
      from: "外部.md",
      to: "归档/外部.md",
      note: { ...out, path: "归档/外部.md", mtime: 444 },
    },
  ];
  const deps: TransferSubmitDeps = {
    api: {
      precheckItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      moveItems: async (dest, items) => {
        sent.push({ dest, items: [...items] });
        return { ok: true, data: { moved } };
      },
      copyItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      cache: {
        getTarget: (ref) => (ref.path === out.path && ref.id === out.id ? out : undefined),
        all: () => [inner, out, other],
      },
    },
    autosave: {
      flushTarget: async (key) => {
        flushed.push(key);
        if (key === noteKey(out)) {
          return { ok: true, target: { id: "out", path: "外部.md", baseMtime: 222 } };
        }
        return { ok: true };
      },
    },
    isStillCurrent: () => true,
  };
  const outcome = await submitTransfer(plan, deps);
  assert.equal(outcome.kind, "moved");
  assert.deepEqual(flushed, [noteKey(out), noteKey(inner)]);
  assert.deepEqual(sent, [
    {
      dest: "归档",
      items: [
        { kind: "folder", path: "工作", fingerprint: "fp-work" },
        { id: "out", path: "外部.md", baseMtime: 222 },
      ],
    },
  ]);

  // 任一篇保存失败整体停下并带回那篇，不发写请求。
  const failureFlushed: string[] = [];
  const failed = await submitTransfer(plan, {
    ...deps,
    api: {
      ...deps.api,
      moveItems: async () => {
        throw new Error("should not submit");
      },
    },
    autosave: {
      flushTarget: async (key) => {
        failureFlushed.push(key);
        if (key === noteKey(inner)) {
          return { ok: false, code: 2004, message: "还没保存好" };
        }
        return { ok: true };
      },
    },
  });
  assert.deepEqual(failureFlushed, [noteKey(out), noteKey(inner)]);
  assert.equal(failed.kind, "flush-failed");
  if (failed.kind === "flush-failed") {
    assert.deepEqual(failed.resolved, { id: "in", path: "工作/内.md", baseMtime: 111 });
    assert.equal(failed.code, 2004);
    assert.equal(failed.message, "还没保存好");
  }
});

test("复制提交带文件夹指纹与最新笔记版本；2004 且在文件夹上重新预检，纯笔记 2004 与其它失败直接交回", async () => {
  const folder = folderSelectionItem("工作");
  const copyPlan: TransferPlan = {
    op: "copy",
    dest: "归档",
    signature: "sig",
    selection: [folder],
    precheck: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作 (2)",
          notes: 0,
          fingerprint: "fp-1",
        }),
      ],
    },
  };
  const copySent: { dest: string; items: ItemTarget[] }[] = [];
  const copiedData: CopyItemsData = {
    folders: [{ from: "工作", to: "归档/工作 (2)" }],
    notes: [],
  };
  const copied = await submitTransfer(copyPlan, {
    api: {
      precheckItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      moveItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      copyItems: async (dest, items) => {
        copySent.push({ dest, items: [...items] });
        return { ok: true, data: copiedData };
      },
      cache: { getTarget: () => undefined, all: () => [] },
    },
    autosave: { flushTarget: async () => ({ ok: true }) },
    isStillCurrent: () => true,
  });
  assert.equal(copied.kind, "copied");
  assert.deepEqual(copySent, [
    {
      dest: "归档",
      items: [{ kind: "folder", path: "工作", fingerprint: "fp-1" }],
    },
  ]);

  // 2004 且含文件夹：重新预检并带回新指纹的确认计划。
  const prechecks: string[] = [];
  const changed = await submitTransfer(copyPlan, {
    api: {
      precheckItems: async (op, dest, items) => {
        prechecks.push(`${op}:${dest}:${(items[0] as { kind?: string }).kind}`);
        return {
          ok: true,
          data: {
            items: [
              precheckEntry({
                kind: "folder",
                path: "工作",
                target: "归档/工作 (2)",
                notes: 1,
                fingerprint: "fp-2",
              }),
            ],
          },
        };
      },
      moveItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      copyItems: async () => ({ ok: false, code: 2004, message: "改过了" }),
      cache: { getTarget: () => undefined, all: () => [] },
    },
    autosave: { flushTarget: async () => ({ ok: true }) },
    isStillCurrent: () => true,
  });
  assert.equal(changed.kind, "changed");
  if (changed.kind === "changed") {
    assert.equal(changed.plan.precheck.items[0]?.fingerprint, "fp-2");
  }
  assert.deepEqual(prechecks, ["copy:归档:folder"]);

  // 拖拽直接执行不再次确认：文件夹 2004 直接按失败交回，不重新预检。
  const immediatePrechecks: string[] = [];
  const immediateFailed = await submitTransfer(copyPlan, {
    api: {
      precheckItems: async () => {
        immediatePrechecks.push("unexpected");
        return { ok: true, data: { items: [] } };
      },
      moveItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      copyItems: async () => ({ ok: false, code: 2004, message: "改过了" }),
      cache: { getTarget: () => undefined, all: () => [] },
    },
    autosave: { flushTarget: async () => ({ ok: true }) },
    isStillCurrent: () => true,
    replanChanged: false,
  });
  assert.equal(immediateFailed.kind, "failed");
  if (immediateFailed.kind === "failed") {
    assert.equal(immediateFailed.failure.code, 2004);
  }
  assert.deepEqual(immediatePrechecks, []);

  // 纯笔记 2004 不重新预检，直接按失败交回。
  const notePlan: TransferPlan = {
    op: "move",
    dest: "归档",
    signature: "sig",
    selection: [noteSelectionItem({ id: "n1", path: "a.md" })],
    precheck: {
      items: [precheckEntry({ kind: "note", id: "n1", path: "a.md", target: "归档/a.md", notes: 1 })],
    },
  };
  const cacheNote = note("n1", "a", "a.md");
  let notePrechecks = 0;
  const noteFailed = await submitTransfer(notePlan, {
    api: {
      precheckItems: async () => {
        notePrechecks += 1;
        return { ok: true, data: { items: [] } };
      },
      moveItems: async () => ({ ok: false, code: 2004, message: "外部改动" }),
      copyItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      cache: { getTarget: () => cacheNote, all: () => [cacheNote] },
    },
    autosave: { flushTarget: async () => ({ ok: true }) },
    isStillCurrent: () => true,
  });
  assert.equal(notePrechecks, 0);
  assert.equal(noteFailed.kind, "failed");
  if (noteFailed.kind === "failed") {
    assert.equal(noteFailed.failure.code, 2004);
    assert.equal(noteFailed.title, "没能移动《a》");
  }

  // 1005/1006/1007 原样交回，不碰关联状态。
  for (const code of [1005, 1006, 1007] as const) {
    const failed = await submitTransfer(copyPlan, {
      api: {
        precheckItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
        moveItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
        copyItems: async () => ({ ok: false, code, message: `错了-${code}` }),
        cache: { getTarget: () => undefined, all: () => [] },
      },
      autosave: { flushTarget: async () => ({ ok: true }) },
      isStillCurrent: () => true,
    });
    assert.equal(failed.kind, "failed");
    if (failed.kind === "failed") {
      assert.equal(failed.failure.code, code);
      assert.equal(failed.failure.message, `错了-${code}`);
    }
  }
});

test("移动成功逐篇迁移夹内与顶层笔记并移除旧文件夹，复制成功不迁移源状态", () => {
  const plan: TransferPlan = {
    op: "move",
    dest: "归档",
    signature: "sig",
    selection: [folderSelectionItem("工作")],
    precheck: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作",
          notes: 1,
          fingerprint: "fp",
        }),
        precheckEntry({
          kind: "note",
          id: "n2",
          path: "外部.md",
          target: "归档/外部.md",
          notes: 1,
        }),
        precheckEntry({
          kind: "note",
          id: "n3",
          path: "归档/已.md",
          target: "归档/已.md",
          notes: 1,
          noop: true,
        }),
      ],
    },
  };
  const innerNew = { ...note("n1", "内", "归档/工作/内.md"), mtime: 333 };
  const outNew = { ...note("n2", "外", "归档/外部.md"), mtime: 444 };
  const noopNote = note("n3", "已", "归档/已.md");
  const moved: MovedItem[] = [
    { kind: "folder", from: "工作", to: "归档/工作" },
    {
      kind: "note",
      id: "n1",
      from: "工作/内.md",
      to: "归档/工作/内.md",
      note: innerNew,
    },
    { kind: "note", id: "n2", from: "外部.md", to: "归档/外部.md", note: outNew },
    {
      kind: "note",
      id: "n3",
      from: "归档/已.md",
      to: "归档/已.md",
      noop: true,
      note: noopNote,
    },
  ];
  const migrations: { previous: NoteRef; next: NoteTarget }[] = [];
  const forgotten: string[][] = [];
  const summary = applyMoveSuccess(
    { moved },
    plan,
    {
      migrateNote: (previous, next) => migrations.push({ previous, next }),
      forgetFolders: (paths) => forgotten.push([...paths]),
    },
  );
  // 夹内笔记与顶层笔记全部迁移，不只迁移选中项；noop 也按返回结果更新目标证据。
  assert.deepEqual(
    migrations.map((item) => [item.previous.id, item.previous.path, item.next.path, item.next.baseMtime]),
    [
      ["n1", "工作/内.md", "归档/工作/内.md", 333],
      ["n2", "外部.md", "归档/外部.md", 444],
      ["n3", "归档/已.md", "归档/已.md", 111],
    ],
  );
  assert.deepEqual(forgotten, [["工作"]]);
  assert.deepEqual(summary.selection, [
    folderSelectionItem("归档/工作"),
    noteSelectionItem({ id: "n2", path: "归档/外部.md" }),
  ]);
  assert.equal(summary.focus?.path, "归档/工作");
  assert.equal(summary.revealPath, "归档/工作");
  assert.equal(summary.hasFolderChange, true);

  // 复制成功：不迁移源，不删旧文件夹；定位到自动编号后的新顶层副本。
  const copyPlan: TransferPlan = {
    op: "copy",
    dest: "归档",
    signature: "sig",
    selection: [folderSelectionItem("工作")],
    precheck: {
      items: [
        precheckEntry({
          kind: "folder",
          path: "工作",
          target: "归档/工作 (2)",
          notes: 1,
          fingerprint: "fp",
        }),
        precheckEntry({
          kind: "note",
          id: "n1",
          path: "外部.md",
          target: "归档/外部 (2).md",
          notes: 1,
        }),
      ],
    },
  };
  const innerCopy = note("new-inner", "内", "归档/工作 (2)/内.md");
  const topCopy = note("new-top", "外", "归档/外部 (2).md");
  const copySummary = applyCopySuccess(
    {
      folders: [{ from: "工作", to: "归档/工作 (2)" }],
      notes: [innerCopy, topCopy],
    },
    copyPlan,
  );
  assert.deepEqual(copySummary.selection, [
    folderSelectionItem("归档/工作 (2)"),
    noteSelectionItem({ id: "new-top", path: "归档/外部 (2).md" }),
  ]);
  assert.equal(copySummary.revealPath, "归档/工作 (2)");
  assert.equal(copySummary.hasFolderChange, true);

  const notesOnlyPlan: TransferPlan = {
    op: "copy",
    dest: "归档",
    signature: "sig",
    selection: [noteSelectionItem({ id: "n1", path: "外部.md" })],
    precheck: {
      items: [
        precheckEntry({
          kind: "note",
          id: "n1",
          path: "外部.md",
          target: "归档/外部 (2).md",
          notes: 1,
        }),
      ],
    },
  };
  const notesOnly = applyCopySuccess({ notes: [topCopy] }, notesOnlyPlan);
  assert.equal(notesOnly.hasFolderChange, false);
  assert.deepEqual(notesOnly.selection, [noteSelectionItem({ id: "new-top", path: "归档/外部 (2).md" })]);
});

test("文件夹重命名编排：先保存夹内笔记再取指纹（先于改名），成功迁移每篇，失败保留状态", async () => {
  const inner = note("n1", "内", "工作/旧/内.md");
  const outside = note("n2", "外", "其他/外.md");
  const calls: string[] = [];
  const migrations: { previous: NoteRef; next: NoteTarget }[] = [];
  const newInner = { ...inner, path: "工作/新/内.md", mtime: 333 };
  const deps: RenameFolderDeps = {
    api: {
      inspectFolder: async (path) => {
        calls.push(`inspect:${path}`);
        return {
          ok: true,
          data: { notes: 1, otherFiles: 0, subfolders: 0, fingerprint: "fp-1" },
        };
      },
      renameFolder: async (path, name, fingerprint) => {
        calls.push(`rename:${path}:${name}:${fingerprint}`);
        return {
          ok: true,
          data: {
            moved: [
              { kind: "folder", from: "工作/旧", to: "工作/新" },
              {
                kind: "note",
                id: "n1",
                from: "工作/旧/内.md",
                to: "工作/新/内.md",
                note: newInner,
              },
            ],
          },
        };
      },
      cache: {
        getTarget: (ref) =>
          [inner, outside].find((item) => item.path === ref.path && item.id === ref.id),
        all: () => [inner, outside],
      },
    },
    autosave: {
      flushTarget: async (key) => {
        calls.push(`flush:${key}`);
        return { ok: true };
      },
    },
    migrateNote: (previous, next) => migrations.push({ previous, next }),
    isStillCurrent: () => true,
  };
  const renamed = await renameFolderInline("工作/旧", "新", deps);
  assert.equal(renamed.kind, "renamed");
  assert.deepEqual(calls, [
    `flush:${noteKey(inner)}`,
    "inspect:工作/旧",
    "rename:工作/旧:新:fp-1",
  ]);
  assert.deepEqual(migrations, [
    {
      previous: { id: "n1", path: "工作/旧/内.md" },
      next: { id: "n1", path: "工作/新/内.md", baseMtime: 333 },
    },
  ]);

  // 夹内笔记保存失败：停下，不取指纹也不改名。
  const flushCalls: string[] = [];
  const flushFailed = await renameFolderInline("工作/旧", "新", {
    ...deps,
    api: {
      ...deps.api,
      inspectFolder: async () => {
        throw new Error("should not inspect");
      },
      renameFolder: async () => {
        throw new Error("should not rename");
      },
    },
    autosave: {
      flushTarget: async () => {
        flushCalls.push("flush");
        return { ok: false, code: 2004, message: "冲突" };
      },
    },
    migrateNote: () => {
      throw new Error("should not migrate");
    },
  });
  assert.equal(flushFailed.kind, "flush-failed");
  if (flushFailed.kind === "flush-failed") {
    assert.deepEqual(flushFailed.resolved, { id: "n1", path: "工作/旧/内.md", baseMtime: 111 });
  }
  assert.deepEqual(flushCalls, ["flush"]);

  // 取指纹失败 1006 用重命名语义，不发改名请求。
  let renameCalls = 0;
  const inspectFailed = await renameFolderInline("工作/旧", "新", {
    ...deps,
    api: {
      ...deps.api,
      inspectFolder: async () => ({
        ok: false,
        code: 1006,
        message: "文件夹里有无法核验的对象，整个文件夹没有删除",
      }),
      renameFolder: async () => {
        renameCalls += 1;
        return { ok: false, code: 0, message: "" };
      },
    },
  });
  assert.equal(inspectFailed.kind, "failed");
  if (inspectFailed.kind === "failed") {
    assert.equal(inspectFailed.code, 1006);
    assert.match(inspectFailed.message, /没有重命名/);
    assert.doesNotMatch(inspectFailed.message, /没有删除/);
  }
  assert.equal(renameCalls, 0);

  // 1005 重名交回原错误，不迁移任何状态。
  const conflict = await renameFolderInline("工作/旧", "新", {
    ...deps,
    api: {
      ...deps.api,
      renameFolder: async () => ({
        ok: false,
        code: 1005,
        message: "这个名称已经存在，换一个试试",
      }),
    },
    migrateNote: () => {
      throw new Error("should not migrate");
    },
  });
  assert.deepEqual(conflict, {
    kind: "failed",
    code: 1005,
    message: "这个名称已经存在，换一个试试",
  });

  // 同大小写重命名后端返回 noop：不迁移。
  const noop = await renameFolderInline("工作/旧", "旧", {
    ...deps,
    api: {
      ...deps.api,
      renameFolder: async () => ({
        ok: true,
        data: { moved: [{ kind: "folder", from: "工作/旧", to: "工作/旧", noop: true }] },
      }),
    },
    migrateNote: () => {
      throw new Error("should not migrate");
    },
  });
  assert.deepEqual(noop, { kind: "noop", path: "工作/旧" });
});

test("提交前等待保存后若会话或选择已变化，返回 stale 且不发写请求", async () => {
  const cacheNote = note("n1", "a", "a.md");
  let current = true;
  let writeCalls = 0;
  const plan: TransferPlan = {
    op: "move",
    dest: "归档",
    signature: "sig",
    selection: [noteSelectionItem(cacheNote)],
    precheck: {
      items: [
        precheckEntry({
          kind: "note",
          id: "n1",
          path: "a.md",
          target: "归档/a.md",
          notes: 1,
        }),
      ],
    },
  };
  const outcome = await submitTransfer(plan, {
    api: {
      precheckItems: async () => ({ ok: false, code: 0, message: "unexpected" }),
      moveItems: async () => {
        writeCalls += 1;
        return { ok: false, code: 0, message: "unexpected" };
      },
      copyItems: async () => {
        writeCalls += 1;
        return { ok: false, code: 0, message: "unexpected" };
      },
      cache: { getTarget: () => cacheNote, all: () => [cacheNote] },
    },
    autosave: {
      flushTarget: async () => {
        current = false;
        return { ok: true };
      },
    },
    isStillCurrent: () => current,
  });
  assert.deepEqual(outcome, { kind: "stale" });
  assert.equal(writeCalls, 0);
});
