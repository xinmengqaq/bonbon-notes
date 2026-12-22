import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import type {
  CopyItemsInput,
  CreateFolderInput,
  CreateInInput,
  DeleteItemsInput,
  DeleteItemTarget,
  DuplicateItemsInput,
  InspectFolderInput,
  ListFoldersInput,
  MoveItemsInput,
  Note,
  OpenWorkspaceFolderInput,
  PrecheckItemsInput,
  RenameFolderInput,
  RevealItemInput,
} from "../shared/types.ts";
import { createDirectory } from "./directory.ts";
import type { DirectoryDeps, DirectoryRequests } from "./directory.ts";

function fakeNote(id: string, path: string, mtime = 111): Note {
  return {
    id,
    title: id,
    path,
    tags: [],
    body: "正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function genHolder(initial = 1) {
  let gen = initial;
  return {
    get: () => gen,
    set: (next: number) => {
      gen = next;
    },
  };
}

function requestsOf(overrides: Partial<DirectoryRequests> = {}): {
  requests: DirectoryRequests;
  revealed: RevealItemInput[];
  opened: OpenWorkspaceFolderInput[];
  listed: ListFoldersInput[];
  createdFolders: CreateFolderInput[];
  createdIn: CreateInInput[];
  inspected: InspectFolderInput[];
  deletedInputs: DeleteItemsInput[];
  duplicatedInputs: DuplicateItemsInput[];
  precheckedInputs: PrecheckItemsInput[];
  movedInputs: MoveItemsInput[];
  copiedInputs: CopyItemsInput[];
  renamedInputs: RenameFolderInput[];
} {
  const revealed: RevealItemInput[] = [];
  const opened: OpenWorkspaceFolderInput[] = [];
  const listed: ListFoldersInput[] = [];
  const createdFolders: CreateFolderInput[] = [];
  const createdIn: CreateInInput[] = [];
  const inspected: InspectFolderInput[] = [];
  const deletedInputs: DeleteItemsInput[] = [];
  const duplicatedInputs: DuplicateItemsInput[] = [];
  const precheckedInputs: PrecheckItemsInput[] = [];
  const movedInputs: MoveItemsInput[] = [];
  const copiedInputs: CopyItemsInput[] = [];
  const renamedInputs: RenameFolderInput[] = [];
  const requests: DirectoryRequests = {
    revealItem: async (input) => {
      revealed.push({ ...input });
      return { ok: true, data: null };
    },
    openWorkspaceFolder: async (input) => {
      opened.push({ ...input });
      return { ok: true, data: null };
    },
    listFolders: async (input) => {
      listed.push({ ...input });
      return { ok: true, data: { dirs: ["工作", "工作/会议记录"] } };
    },
    createFolder: async (input) => {
      createdFolders.push({ ...input });
      return { ok: true, data: { path: input.parent === "" ? input.name : `${input.parent}/${input.name}` } };
    },
    createIn: async (input) => {
      createdIn.push({
        ...input,
        ...(input.tags === undefined ? {} : { tags: [...input.tags] }),
      });
      return {
        ok: true,
        data: fakeNote("new-note", `${input.dir === "" ? "" : `${input.dir}/`}新的一页.md`, 333),
      };
    },
    inspectFolder: async (input) => {
      inspected.push({ ...input });
      return {
        ok: true,
        data: { notes: 2, otherFiles: 1, subfolders: 1, fingerprint: "fp-1" },
      };
    },
    deleteItems: async (input) => {
      deletedInputs.push({
        gen: input.gen,
        items: input.items.map((item) => ({ ...item })),
      });
      return {
        ok: true,
        data: {
          deleted: input.items.map((item) =>
            item.kind === "folder"
              ? { id: "", path: item.path, kind: "folder" }
              : { id: item.id, path: item.path },
          ),
        },
      };
    },
    duplicateItems: async (input) => {
      duplicatedInputs.push({
        gen: input.gen,
        items: input.items.map((item) => ({ ...item })),
      });
      return {
        ok: true,
        data: {
          notes: input.items.map((item, index) =>
            fakeNote(`copy-${index}-${item.id}`, `副本/${item.path}`, 222),
          ),
        },
      };
    },
    precheckItems: async (input) => {
      precheckedInputs.push({
        gen: input.gen,
        op: input.op,
        dest: input.dest,
        items: input.items.map((item) => ({ ...item })),
      });
      return {
        ok: true,
        data: {
          items: input.items.map((item) => ({
            kind: item.kind === "folder" ? "folder" : "note",
            ...(item.kind === "folder" ? { fingerprint: `fp-${item.path}` } : { id: item.id }),
            path: item.path,
            target: `${input.dest === "" ? "" : `${input.dest}/`}${item.path.split("/").pop()}`,
            notes: 1,
          })),
        },
      };
    },
    moveItems: async (input) => {
      movedInputs.push({
        gen: input.gen,
        dest: input.dest,
        items: input.items.map((item) => ({ ...item })),
      });
      return {
        ok: true,
        data: {
          moved: input.items.map((item) => {
            const name = item.path.split("/").pop()!;
            const to = `${input.dest === "" ? "" : `${input.dest}/`}${name}`;
            if (item.kind === "folder") {
              return { kind: "folder", from: item.path, to };
            }
            return {
              kind: "note",
              id: item.id,
              from: item.path,
              to,
              note: fakeNote(item.id!, to, 444),
            };
          }),
        },
      };
    },
    copyItems: async (input) => {
      copiedInputs.push({
        gen: input.gen,
        dest: input.dest,
        items: input.items.map((item) => ({ ...item })),
      });
      return {
        ok: true,
        data: {
          ...(input.items.some((item) => item.kind === "folder")
            ? {
                folders: input.items
                  .filter((item) => item.kind === "folder")
                  .map((item) => ({
                    from: item.path,
                    to: `${input.dest === "" ? "" : `${input.dest}/`}${item.path.split("/").pop()} (2)`,
                  })),
              }
            : {}),
          notes: input.items
            .filter((item) => item.kind !== "folder")
            .map((_item, index) =>
              fakeNote(`copied-${index}`, `${input.dest === "" ? "" : `${input.dest}/`}副本.md`, 555),
            ),
        },
      };
    },
    renameFolder: async (input) => {
      renamedInputs.push({ ...input });
      const parent = input.path.includes("/")
        ? input.path.slice(0, input.path.lastIndexOf("/"))
        : "";
      const to = parent === "" ? input.name : `${parent}/${input.name}`;
      return {
        ok: true,
        data: {
          moved: [{ kind: "folder", from: input.path, to }],
        },
      };
    },
    ...overrides,
  };
  return {
    requests,
    revealed,
    opened,
    listed,
    createdFolders,
    createdIn,
    inspected,
    deletedInputs,
    duplicatedInputs,
    precheckedInputs,
    movedInputs,
    copiedInputs,
    renamedInputs,
  };
}

function depsOf(allNotes: Note[] = []): {
  deps: DirectoryDeps;
  removed: { id: string; path: string }[];
  added: Note[];
  renamed: { previousPath: string; note: Note }[];
  invalidated: string[][];
} {
  const removed: { id: string; path: string }[] = [];
  const added: Note[] = [];
  const renamed: { previousPath: string; note: Note }[] = [];
  const invalidated: string[][] = [];
  const deps: DirectoryDeps = {
    cache: {
      remove: (path, id) => {
        removed.push({ path, id });
        return true;
      },
      add: (note) => {
        added.push(note);
      },
      rename: (previousPath, note) => {
        renamed.push({ previousPath, note });
      },
      all: () => [...allNotes],
    },
    invalidateTargets: (paths) => {
      invalidated.push([...paths]);
    },
  };
  return { deps, removed, added, renamed, invalidated };
}

const GENERIC_FAILURE: Outcome<unknown> = {
  ok: false,
  code: 0,
  message: messageOf(undefined),
};

test("revealItem 带路径和发起时库代际调用，Unit 成功返回 null", async () => {
  const h = genHolder(7);
  const { requests, revealed } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const outcome = await directory.revealItem("工作/周一.md");

  assert.deepEqual(outcome, { ok: true, data: null });
  assert.deepEqual(revealed, [{ path: "工作/周一.md", gen: 7 }]);
});

test("openWorkspaceFolder 只带发起时库代际调用，Unit 成功返回 null", async () => {
  const h = genHolder(3);
  const { requests, opened } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const outcome = await directory.openWorkspaceFolder();

  assert.deepEqual(outcome, { ok: true, data: null });
  assert.deepEqual(opened, [{ gen: 3 }]);
});

test("失败结果原样交回，不改成通用失败", async () => {
  const h = genHolder(1);
  const failure: Outcome<null> = { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" };
  const { requests } = requestsOf({
    revealItem: async () => failure,
    openWorkspaceFolder: async () => failure,
  });
  const directory = createDirectory(requests, depsOf().deps, h.get);

  assert.deepEqual(await directory.revealItem("工作/周一.md"), failure);
  assert.deepEqual(await directory.openWorkspaceFolder(), failure);
});

test("请求在途时换库或解绑：迟到回包按失败丢弃", async () => {
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const { requests } = requestsOf({
    revealItem: () => gate.promise,
    openWorkspaceFolder: () => gate.promise,
  });
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const revealPending = directory.revealItem("工作");
  h.set(3);
  gate.resolve({ ok: true, data: null });
  assert.deepEqual(await revealPending, GENERIC_FAILURE);

  const openPending = directory.openWorkspaceFolder();
  h.set(0);
  gate.resolve({ ok: false, code: 9000, message: "系统打不开这个文件夹" });
  assert.deepEqual(await openPending, GENERIC_FAILURE);
});

test("空路径、无库根或请求发出前校验不通过时不调用桥", async () => {
  const h = genHolder(0);
  const { requests, revealed, opened } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);

  assert.deepEqual(await directory.revealItem(""), GENERIC_FAILURE);
  assert.deepEqual(await directory.revealItem("工作"), GENERIC_FAILURE);
  assert.deepEqual(await directory.openWorkspaceFolder(), GENERIC_FAILURE);

  h.set(1);
  assert.deepEqual(await directory.revealItem(""), GENERIC_FAILURE);
  assert.deepEqual(revealed, []);
  assert.deepEqual(opened, []);
});

test("成功响应带非 Unit 的 data 时按畸形响应处理", async () => {
  const h = genHolder(1);
  const { requests } = requestsOf({
    revealItem: async () => ({ ok: true, data: "unexpected" }),
    openWorkspaceFolder: async () => ({ ok: true, data: { path: "x" } }),
  });
  const directory = createDirectory(requests, depsOf().deps, h.get);

  assert.deepEqual(await directory.revealItem("工作"), GENERIC_FAILURE);
  assert.deepEqual(await directory.openWorkspaceFolder(), GENERIC_FAILURE);
});

test("deleteItems 带发起时代际与目标证据调用一次桥，成功后逐条移除副本并失效路径映射", async () => {
  const h = genHolder(5);
  const { requests, deletedInputs } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const targets: DeleteItemTarget[] = [
    { id: "n1", path: "工作/一.md", baseMtime: 111 },
    { id: "n1", path: "工作/二.md", baseMtime: 222 },
  ];

  const outcome = await directory.deleteItems(targets);

  assert.deepEqual(outcome, {
    ok: true,
    data: {
      deleted: [
        { id: "n1", path: "工作/一.md" },
        { id: "n1", path: "工作/二.md" },
      ],
    },
  });
  assert.deepEqual(deletedInputs, [{ gen: 5, items: targets }]);
  assert.deepEqual(store.removed, [
    { path: "工作/一.md", id: "n1" },
    { path: "工作/二.md", id: "n1" },
  ]);
  assert.deepEqual(store.invalidated, [["工作/一.md", "工作/二.md"]]);
});

test("deleteItems 输入为空、缺字段、版本非正或代际为 0 时不调用桥也不碰副本", async () => {
  const h = genHolder(1);
  const { requests, deletedInputs } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const valid: DeleteItemTarget = { id: "n1", path: "一.md", baseMtime: 111 };
  const invalidInputs: DeleteItemTarget[][] = [
    [],
    [{ ...valid, id: "" }],
    [{ ...valid, path: "" }],
    [{ ...valid, baseMtime: 0 }],
    [{ ...valid, baseMtime: -1 }],
    [{ ...valid, baseMtime: Number.NaN }],
    [{ ...valid, baseMtime: Number.POSITIVE_INFINITY }],
  ];

  for (const targets of invalidInputs) {
    assert.deepEqual(await directory.deleteItems(targets), GENERIC_FAILURE);
  }
  h.set(0);
  assert.deepEqual(await directory.deleteItems([valid]), GENERIC_FAILURE);
  h.set(Number.NaN);
  assert.deepEqual(await directory.deleteItems([valid]), GENERIC_FAILURE);

  assert.deepEqual(deletedInputs, []);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(store.invalidated, []);
});

test("deleteItems 在途时换库或解绑：迟到成功回包丢弃且不碰副本", async () => {
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const { requests } = requestsOf({ deleteItems: () => gate.promise });
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const targets: DeleteItemTarget[] = [{ id: "n1", path: "一.md", baseMtime: 111 }];

  const pending = directory.deleteItems(targets);
  h.set(3);
  gate.resolve({ ok: true, data: { deleted: [{ id: "n1", path: "一.md" }] } });

  assert.deepEqual(await pending, GENERIC_FAILURE);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(store.invalidated, []);
});

test("deleteItems 成功响应畸形或夹带未请求对象时按失败处理，不碰副本", async () => {
  const h = genHolder(1);
  const targets: DeleteItemTarget[] = [{ id: "n1", path: "一.md", baseMtime: 111 }];
  const malformed: unknown[] = [
    null,
    {},
    { deleted: "x" },
    { deleted: [null] },
    { deleted: [{ id: 1, path: "一.md" }] },
    { deleted: [{ id: "n1", path: 1 }] },
    { deleted: [{ id: "", path: "一.md" }] },
    { deleted: [{ id: "n1", path: "" }] },
    { deleted: [{ id: "other", path: "一.md" }] },
    {
      deleted: [
        { id: "n1", path: "一.md" },
        { id: "n2", path: "二.md" },
      ],
    },
  ];

  for (const data of malformed) {
    const { requests } = requestsOf({
      deleteItems: async () => ({ ok: true, data }),
    });
    const store = depsOf();
    const directory = createDirectory(requests, store.deps, h.get);
    assert.deepEqual(await directory.deleteItems(targets), GENERIC_FAILURE);
    assert.deepEqual(store.removed, []);
    assert.deepEqual(store.invalidated, []);
  }
});

test("deleteItems 失败原样交回（含目录文案与 detail），不碰副本；桥抛错按失败处理", async () => {
  const h = genHolder(1);
  const targets: DeleteItemTarget[] = [{ id: "n1", path: "一.md", baseMtime: 111 }];
  const blocked: Outcome<DeleteItemsInput> = {
    ok: false,
    code: 2008,
    message: "这次删除没能全部恢复：一.md 没能放回原处，还在系统回收站里",
  };
  const failed = requestsOf({ deleteItems: async () => blocked });
  const store = depsOf();
  const directory = createDirectory(failed.requests, store.deps, h.get);

  assert.deepEqual(await directory.deleteItems(targets), blocked);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(store.invalidated, []);

  const thrown = requestsOf({
    deleteItems: async () => {
      throw new Error("bridge is gone");
    },
  });
  const directory2 = createDirectory(thrown.requests, store.deps, h.get);
  assert.deepEqual(await directory2.deleteItems(targets), GENERIC_FAILURE);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(store.invalidated, []);
});

test("duplicateItems 按去重目标发起请求，成功后按响应顺序加入新副本并失效新路径映射", async () => {
  const h = genHolder(5);
  const { requests, duplicatedInputs } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const t1 = { id: "n1", path: "工作/一.md", baseMtime: 111 };
  const t2 = { id: "n2", path: "二.md", baseMtime: 222 };

  const outcome = await directory.duplicateItems([t1, t2, t1]);

  assert.equal(outcome.ok, true);
  assert.deepEqual(duplicatedInputs, [{ gen: 5, items: [t1, t2] }]);
  assert.deepEqual(
    store.added.map((note) => [note.id, note.path]),
    [
      ["copy-0-n1", "副本/工作/一.md"],
      ["copy-1-n2", "副本/二.md"],
    ],
  );
  assert.deepEqual(store.invalidated, [["副本/工作/一.md", "副本/二.md"]]);
  assert.deepEqual(store.removed, []);
});

test("duplicateItems 非法输入不调桥也不碰副本", async () => {
  const h = genHolder(1);
  const { requests, duplicatedInputs } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const valid = { id: "n1", path: "一.md", baseMtime: 111 };

  const badTargets: unknown[] = [
    [],
    [{ ...valid, id: "" }],
    [{ ...valid, path: "" }],
    [{ ...valid, baseMtime: 0 }],
    [{ ...valid, baseMtime: -1 }],
    [{ ...valid, baseMtime: Number.NaN }],
    [{ ...valid, baseMtime: Number.POSITIVE_INFINITY }],
    [valid, { ...valid, baseMtime: 222 }],
    "x",
  ];
  for (const targets of badTargets) {
    assert.deepEqual(await directory.duplicateItems(targets as never), GENERIC_FAILURE);
  }

  h.set(0);
  assert.deepEqual(await directory.duplicateItems([valid]), GENERIC_FAILURE);
  h.set(Number.NaN);
  assert.deepEqual(await directory.duplicateItems([valid]), GENERIC_FAILURE);

  assert.deepEqual(duplicatedInputs, []);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);
});

test("duplicateItems 在途换库或解绑：迟到成功回包丢弃且不碰副本", async () => {
  const valid = { id: "n1", path: "一.md", baseMtime: 111 };
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const store = depsOf();
  const directory = createDirectory(
    requestsOf({ duplicateItems: () => gate.promise }).requests,
    store.deps,
    h.get,
  );
  const duplicatePending = directory.duplicateItems([valid]);
  h.set(0);
  gate.resolve({ ok: true, data: { notes: [fakeNote("copy", "副本/一.md")] } });
  assert.deepEqual(await duplicatePending, GENERIC_FAILURE);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);
});

test("duplicateItems 成功响应畸形、数量不符、占用源对象或彼此重复时失败且不碰副本", async () => {
  const h = genHolder(1);
  const t1 = { id: "n1", path: "工作/一.md", baseMtime: 111 };
  const t2 = { id: "n2", path: "工作/二.md", baseMtime: 222 };
  const copy1 = fakeNote("copy-1", "工作/一副本.md");
  const copy2 = fakeNote("copy-2", "工作/二副本.md");
  const invalidNote = { id: "copy-3", title: "坏" };
  const malformed: unknown[] = [
    null,
    {},
    { notes: "x" },
    { notes: [null] },
    { notes: [invalidNote, copy2] },
    { notes: [copy1] },
    { notes: [copy1, copy2, fakeNote("copy-3", "工作/三副本.md")] },
    { notes: [{ ...copy1, id: "n1" }, copy2] },
    { notes: [{ ...copy1, path: "工作/一.md" }, copy2] },
    { notes: [{ ...copy1, id: "" }, copy2] },
    { notes: [{ ...copy1, path: "" }, copy2] },
    { notes: [{ ...copy1, id: "copy-x" }, { ...copy2, id: "copy-x" }] },
    { notes: [{ ...copy1, path: "同.md" }, { ...copy2, path: "同.md" }] },
  ];

  for (const data of malformed) {
    const store = depsOf();
    const directory = createDirectory(
      requestsOf({ duplicateItems: async () => ({ ok: true, data }) }).requests,
      store.deps,
      h.get,
    );
    assert.deepEqual(await directory.duplicateItems([t1, t2]), GENERIC_FAILURE);
    assert.deepEqual(store.added, []);
    assert.deepEqual(store.invalidated, []);
  }
});

test("duplicateItems 失败结果原样交回且不碰副本；桥抛错按失败处理", async () => {
  const h = genHolder(1);
  const valid = { id: "n1", path: "一.md", baseMtime: 111 };

  const duplicateFailed: Outcome<unknown> = {
    ok: false,
    code: 2007,
    message: "这次操作没有完成，所有文件都放回了原处，可以再试一次",
  };
  const store = depsOf();
  const directory = createDirectory(
    requestsOf({ duplicateItems: async () => duplicateFailed }).requests,
    store.deps,
    h.get,
  );
  assert.deepEqual(await directory.duplicateItems([valid]), duplicateFailed);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);

  const thrownStore = depsOf();
  const thrown = requestsOf({
    duplicateItems: async () => {
      throw new Error("bridge gone");
    },
  });
  const directory2 = createDirectory(thrown.requests, thrownStore.deps, h.get);
  assert.deepEqual(await directory2.duplicateItems([valid]), GENERIC_FAILURE);
  assert.deepEqual(thrownStore.added, []);
  assert.deepEqual(thrownStore.invalidated, []);
});

test("listFolders 捕获发起时代际并返回校验过的目录列表", async () => {
  const h = genHolder(4);
  const { requests, listed } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const outcome = await directory.listFolders();

  assert.deepEqual(outcome, { ok: true, data: { dirs: ["工作", "工作/会议记录"] } });
  assert.deepEqual(listed, [{ gen: 4 }]);
});

test("listFolders 失败原样交回；响应畸形、重复或非法路径按失败处理", async () => {
  const h = genHolder(1);
  const failureOutcome: Outcome<unknown> = { ok: false, code: 2003, message: "读不到笔记文件夹" };
  const failed = createDirectory(
    requestsOf({ listFolders: async () => failureOutcome }).requests,
    depsOf().deps,
    h.get,
  );
  assert.deepEqual(await failed.listFolders(), failureOutcome);

  const malformed: unknown[] = [
    null,
    {},
    { dirs: "工作" },
    { dirs: [1] },
    { dirs: [""] },
    { dirs: ["/工作"] },
    { dirs: ["工作/"] },
    { dirs: ["工作\\会议"] },
    { dirs: ["工作/../x"] },
    { dirs: ["工作", "工作"] },
  ];
  for (const data of malformed) {
    const directory = createDirectory(
      requestsOf({ listFolders: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      h.get,
    );
    assert.deepEqual(await directory.listFolders(), GENERIC_FAILURE);
  }

  const thrown = createDirectory(
    requestsOf({
      listFolders: async () => {
        throw new Error("bridge gone");
      },
    }).requests,
    depsOf().deps,
    h.get,
  );
  assert.deepEqual(await thrown.listFolders(), GENERIC_FAILURE);
});

test("listFolders 在途换库时丢弃迟到回包；无当前代际不调用桥", async () => {
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const { requests, listed } = requestsOf({ listFolders: () => gate.promise });
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const pending = directory.listFolders();
  h.set(3);
  gate.resolve({ ok: true, data: { dirs: ["工作"] } });
  assert.deepEqual(await pending, GENERIC_FAILURE);

  h.set(0);
  assert.deepEqual(await directory.listFolders(), GENERIC_FAILURE);
  assert.deepEqual(listed, []);
});

test("createFolder 带父目录、名称与发起时代际调用，成功后返回实际路径", async () => {
  const h = genHolder(6);
  const { requests, createdFolders } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);

  const outcome = await directory.createFolder("工作", "会议记录");

  assert.deepEqual(outcome, { ok: true, data: { path: "工作/会议记录" } });
  assert.deepEqual(createdFolders, [{ parent: "工作", name: "会议记录", gen: 6 }]);

  assert.deepEqual(await directory.createFolder(".", "根目录文件夹"), {
    ok: true,
    data: { path: "根目录文件夹" },
  });
  assert.deepEqual(createdFolders.at(-1), { parent: "", name: "根目录文件夹", gen: 6 });
});

test("createFolder 失败（含 1005 重名）原样交回；响应畸形或非法输入不伪造成功", async () => {
  const h = genHolder(1);
  const taken: Outcome<unknown> = { ok: false, code: 1005, message: "这个名字已经存在，换一个试试" };
  const failed = createDirectory(
    requestsOf({ createFolder: async () => taken }).requests,
    depsOf().deps,
    h.get,
  );
  assert.deepEqual(await failed.createFolder("工作", "会议记录"), taken);

  for (const data of [null, {}, { path: "" }, { path: 1 }, { path: "/越界" }, { path: "工作/../x" }]) {
    const directory = createDirectory(
      requestsOf({ createFolder: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      h.get,
    );
    assert.deepEqual(await directory.createFolder("", "新文件夹"), GENERIC_FAILURE);
  }

  const { requests, createdFolders } = requestsOf();
  const directory = createDirectory(requests, depsOf().deps, h.get);
  assert.deepEqual(await directory.createFolder("../escape", "新文件夹"), GENERIC_FAILURE);
  assert.deepEqual(await directory.createFolder("工作", 1 as never), GENERIC_FAILURE);
  h.set(0);
  assert.deepEqual(await directory.createFolder("工作", "新文件夹"), GENERIC_FAILURE);
  assert.deepEqual(createdFolders, []);
});

test("createFolder 在途换库时丢弃迟到成功回包", async () => {
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const directory = createDirectory(
    requestsOf({ createFolder: () => gate.promise }).requests,
    depsOf().deps,
    h.get,
  );
  const pending = directory.createFolder("工作", "新文件夹");
  h.set(3);
  gate.resolve({ ok: true, data: { path: "工作/新文件夹" } });
  assert.deepEqual(await pending, GENERIC_FAILURE);
});

test("createIn 带目标目录、字段与代际调用，成功后把响应笔记加入副本并失效目标映射", async () => {
  const h = genHolder(5);
  const { requests, createdIn } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  const outcome = await directory.createIn("工作/会议记录", {
    title: "周一例会",
    tags: ["工作"],
    cover: { data: "QUJD" },
  });

  assert.equal(outcome.ok, true);
  assert.deepEqual(createdIn, [
    {
      dir: "工作/会议记录",
      title: "周一例会",
      tags: ["工作"],
      cover: { data: "QUJD" },
      gen: 5,
    },
  ]);
  assert.deepEqual(
    store.added.map((note) => [note.id, note.path]),
    [["new-note", "工作/会议记录/新的一页.md"]],
  );
  assert.deepEqual(store.invalidated, [["工作/会议记录/新的一页.md"]]);
});

test("createIn 支持根目录与不带 cover 的输入；失败不动副本", async () => {
  const h = genHolder(2);
  const calls: CreateInInput[] = [];
  const { requests } = requestsOf({
    createIn: async (input) => {
      calls.push({ ...input });
      return { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" };
    },
  });
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  assert.deepEqual(
    await directory.createIn("", { title: "根笔记", tags: [] }),
    { ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" },
  );
  assert.deepEqual(calls, [{ dir: "", title: "根笔记", tags: [], gen: 2 }]);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);
});

test("createIn 非法输入、代际为 0 或响应笔记畸形时不调用/不碰副本", async () => {
  const h = genHolder(1);
  const { requests, createdIn } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);
  const badInputs: unknown[] = [
    null,
    { title: 1, tags: [] },
    { title: "x", tags: "x" },
    { title: "x", tags: [1] },
    { title: "x", tags: [], cover: { data: 1 } },
  ];
  for (const input of badInputs) {
    assert.deepEqual(
      await directory.createIn("工作", input as never),
      GENERIC_FAILURE,
    );
  }
  assert.deepEqual(await directory.createIn("../x", { title: "x", tags: [] }), GENERIC_FAILURE);
  h.set(0);
  assert.deepEqual(await directory.createIn("工作", { title: "x", tags: [] }), GENERIC_FAILURE);
  assert.deepEqual(createdIn, []);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);

  for (const data of [null, {}, { id: "n1" }, { ...fakeNote("new", "x.md"), id: "" }, { ...fakeNote("new", "x.md"), path: "" }, { ...fakeNote("new", "x.md"), path: "/abs.md" }]) {
    const badStore = depsOf();
    const bad = createDirectory(
      requestsOf({ createIn: async () => ({ ok: true, data }) }).requests,
      badStore.deps,
      genHolder(1).get,
    );
    assert.deepEqual(await bad.createIn("工作", { title: "x", tags: [] }), GENERIC_FAILURE);
    assert.deepEqual(badStore.added, []);
    assert.deepEqual(badStore.invalidated, []);
  }
});

test("createIn 在途换库时迟到成功回包丢弃且不碰副本；桥抛错按失败处理", async () => {
  const h = genHolder(2);
  const gate = deferred<Outcome<unknown>>();
  const store = depsOf();
  const directory = createDirectory(
    requestsOf({ createIn: () => gate.promise }).requests,
    store.deps,
    h.get,
  );
  const pending = directory.createIn("工作", { title: "x", tags: [] });
  h.set(3);
  gate.resolve({ ok: true, data: fakeNote("new", "工作/x.md") });
  assert.deepEqual(await pending, GENERIC_FAILURE);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);

  const thrown = createDirectory(
    requestsOf({
      createIn: async () => {
        throw new Error("bridge gone");
      },
    }).requests,
    depsOf().deps,
    h.get,
  );
  assert.deepEqual(await thrown.createIn("工作", { title: "x", tags: [] }), GENERIC_FAILURE);
});

test("inspectFolder 捕获代际、校验三类数量与指纹形状，不碰副本", async () => {
  const h = genHolder(4);
  const { requests, inspected } = requestsOf();
  const store = depsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  const outcome = await directory.inspectFolder("工作");
  assert.deepEqual(outcome, {
    ok: true,
    data: { notes: 2, otherFiles: 1, subfolders: 1, fingerprint: "fp-1" },
  });
  assert.deepEqual(inspected, [{ path: "工作", gen: 4 }]);
  assert.deepEqual(store.removed, []);
  assert.deepEqual(store.invalidated, []);

  assert.deepEqual(await directory.inspectFolder(""), GENERIC_FAILURE);
  assert.deepEqual(await directory.inspectFolder("."), GENERIC_FAILURE);
  h.set(0);
  assert.deepEqual(await directory.inspectFolder("工作"), GENERIC_FAILURE);
  h.set(Number.NaN);
  assert.deepEqual(await directory.inspectFolder("工作"), GENERIC_FAILURE);
  assert.equal(inspected.length, 1);

  const malformed: unknown[] = [
    null,
    {},
    { notes: 1, otherFiles: 1, subfolders: 1, fingerprint: "" },
    { notes: -1, otherFiles: 1, subfolders: 1, fingerprint: "f" },
    { notes: 1.5, otherFiles: 1, subfolders: 1, fingerprint: "f" },
    { notes: "1", otherFiles: 1, subfolders: 1, fingerprint: "f" },
    { notes: 1, otherFiles: 1, subfolders: 1, fingerprint: 9 },
  ];
  for (const data of malformed) {
    const ctx = genHolder(1);
    const directory2 = createDirectory(
      requestsOf({ inspectFolder: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      ctx.get,
    );
    assert.deepEqual(await directory2.inspectFolder("工作"), GENERIC_FAILURE);
  }
});

test("inspectFolder 失败原样交回，迟到回包按失败丢弃", async () => {
  const h = genHolder(3);
  const blocked: Outcome<unknown> = { ok: false, code: 1006, message: "文件夹里有无法核验的对象" };
  const directory = createDirectory(
    requestsOf({ inspectFolder: async () => blocked }).requests,
    depsOf().deps,
    h.get,
  );
  assert.deepEqual(await directory.inspectFolder("工作"), blocked);

  const gate = deferred<Outcome<unknown>>();
  const h2 = genHolder(2);
  const directory2 = createDirectory(
    requestsOf({ inspectFolder: () => gate.promise }).requests,
    depsOf().deps,
    h2.get,
  );
  const pending = directory2.inspectFolder("工作");
  h2.set(3);
  gate.resolve({ ok: true, data: { notes: 0, otherFiles: 0, subfolders: 0, fingerprint: "f" } });
  assert.deepEqual(await pending, GENERIC_FAILURE);
});

test("deleteItems 接受文件夹项与指纹，成功后清理夹内副本、保留夹外副本", async () => {
  const h = genHolder(6);
  const { requests, deletedInputs } = requestsOf();
  const store = depsOf([
    fakeNote("n1", "工作/一.md"),
    fakeNote("n2", "工作/会议/二.md"),
    fakeNote("n3", "工作备份/三.md"),
    fakeNote("n4", "外部.md"),
  ]);
  const directory = createDirectory(requests, store.deps, h.get);
  const targets: DeleteItemTarget[] = [
    { kind: "folder", path: "工作", fingerprint: "fp-folder" },
    { id: "n4", path: "外部.md", baseMtime: 444 },
  ];

  const outcome = await directory.deleteItems(targets);

  assert.deepEqual(outcome, {
    ok: true,
    data: {
      deleted: [
        { id: "", path: "工作", kind: "folder" },
        { id: "n4", path: "外部.md" },
      ],
    },
  });
  assert.deepEqual(deletedInputs, [
    {
      gen: 6,
      items: [
        { kind: "folder", path: "工作", fingerprint: "fp-folder" },
        { id: "n4", path: "外部.md", baseMtime: 444 },
      ],
    },
  ]);
  assert.deepEqual(store.removed, [
    { path: "工作/一.md", id: "n1" },
    { path: "工作/会议/二.md", id: "n2" },
    { path: "外部.md", id: "n4" },
  ]);
  assert.deepEqual(store.invalidated, [["工作/一.md", "工作/会议/二.md", "外部.md"]]);
});

test("deleteItems 文件夹校验失败路径：缺指纹、越权字段、畸形响应、夹带夹内笔记", async () => {
  const h = genHolder(1);
  const badInputs: DeleteItemTarget[][] = [
    [],
    [{ kind: "folder", path: "工作" }],
    [{ kind: "folder", path: "", fingerprint: "fp" }],
    [{ kind: "folder", path: "工作", fingerprint: "" }],
    [{ kind: "folder", path: "工作", fingerprint: "fp", id: "x" }],
    [{ kind: "folder", path: "工作", fingerprint: "fp", baseMtime: 9 }],
    [{ id: "n1", path: "一.md", baseMtime: 111, fingerprint: "fp" }],
  ];
  for (const targets of badInputs) {
    const { requests, deletedInputs } = requestsOf();
    const store = depsOf();
    const directory = createDirectory(requests, store.deps, h.get);
    assert.deepEqual(await directory.deleteItems(targets), GENERIC_FAILURE);
    assert.deepEqual(deletedInputs, []);
    assert.deepEqual(store.removed, []);
    assert.deepEqual(store.invalidated, []);
  }

  const folderTarget: DeleteItemTarget = { kind: "folder", path: "工作", fingerprint: "fp" };
  const malformed: unknown[] = [
    { deleted: [{ path: "工作", kind: "folder" }] },
    { deleted: [{ id: "x", path: "工作", kind: "folder" }] },
    { deleted: [{ id: "", path: "其它", kind: "folder" }] },
    { deleted: [{ id: "n1", path: "工作/一.md" }] },
    { deleted: [{ id: "", path: "工作", kind: "unknown" }] },
  ];
  for (const data of malformed) {
    const store = depsOf([fakeNote("n1", "工作/一.md")]);
    const directory = createDirectory(
      requestsOf({ deleteItems: async () => ({ ok: true, data }) }).requests,
      store.deps,
      h.get,
    );
    assert.deepEqual(await directory.deleteItems([folderTarget]), GENERIC_FAILURE);
    assert.deepEqual(store.removed, []);
    assert.deepEqual(store.invalidated, []);
  }
});

test("precheckItems 捕获代际并校验响应，不碰副本", async () => {
  const h = genHolder(4);
  const store = depsOf();
  const { requests, precheckedInputs } = requestsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  const outcome = await directory.precheckItems("move", "归档", [
    { kind: "folder", path: "工作/项目" },
    { id: "n1", path: "工作/一.md", baseMtime: 111 },
  ]);

  assert.deepEqual(outcome, {
    ok: true,
    data: {
      items: [
        { kind: "folder", path: "工作/项目", target: "归档/项目", notes: 1, fingerprint: "fp-工作/项目" },
        { kind: "note", id: "n1", path: "工作/一.md", target: "归档/一.md", notes: 1 },
      ],
    },
  });
  assert.deepEqual(precheckedInputs, [
    {
      gen: 4,
      op: "move",
      dest: "归档",
      items: [
        { kind: "folder", path: "工作/项目" },
        { id: "n1", path: "工作/一.md", baseMtime: 111 },
      ],
    },
  ]);
  assert.deepEqual(store.added, []);
  assert.deepEqual(store.invalidated, []);
});

test("precheckItems 非法输入、代际变化与畸形响应按失败处理", async () => {
  const h = genHolder(2);
  for (const [op, dest, targets] of [
    ["move", "工作", []],
    ["delete", "工作", [{ id: "n1", path: "a.md", baseMtime: 1 }]],
    ["move", "工作", [{ id: "n1", path: "a.md" }]],
    ["move", "工作", [{ id: "n1", path: "a.md", baseMtime: 1, fingerprint: "fp" }]],
    ["move", "工作", [{ kind: "folder", path: "a", baseMtime: 1 }]],
    ["move", "工作", [{ kind: "folder", path: "a", fingerprint: "" }]],
    ["move", "../x", [{ kind: "folder", path: "a" }]],
  ] as const) {
    const store = depsOf();
    const directory = createDirectory(requestsOf().requests, store.deps, h.get);
    assert.deepEqual(
      await directory.precheckItems(op as "move" | "copy", dest, targets as never),
      GENERIC_FAILURE,
    );
  }
  const gate = deferred<Outcome<unknown>>();
  const { requests } = requestsOf({ precheckItems: () => gate.promise });
  const directory = createDirectory(requests, depsOf().deps, h.get);
  const pending = directory.precheckItems("copy", "归档", [{ kind: "folder", path: "工作" }]);
  h.set(3);
  gate.resolve({ ok: true, data: { items: [{ kind: "folder", path: "工作", target: "归档/工作", notes: 0, fingerprint: "fp-work" }] } });
  assert.deepEqual(await pending, GENERIC_FAILURE);
  h.set(4);
  for (const data of [
    null,
    { items: "bad" },
    { items: [{ kind: "unknown", path: "a", target: "b", notes: 1 }] },
    { items: [{ kind: "note", path: "a", target: "b", notes: 1.5 }] },
    { items: [{ kind: "folder", path: "a", target: "b", notes: 0, conflict: "yes" }] },
    { items: [{ kind: "folder", path: "a", target: "b", notes: 0 }] },
    { items: [{ kind: "note", path: "a", target: "b", notes: 1, id: "n1", fingerprint: "fp" }] },
    { items: [], conflicts: [""] },
  ]) {
    const bad = createDirectory(
      requestsOf({ precheckItems: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      h.get,
    );
    assert.deepEqual(
      await bad.precheckItems("move", "归档", [{ kind: "folder", path: "工作" }]),
      GENERIC_FAILURE,
    );
  }
});

test("moveItems 成功后按旧路径→新路径迁移笔记副本并失效映射", async () => {
  const h = genHolder(8);
  const store = depsOf();
  const { requests, movedInputs } = requestsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  const outcome = await directory.moveItems("归档", [
    { kind: "folder", path: "工作/项目", fingerprint: "fp-工作/项目" },
    { id: "n1", path: "工作/一.md", baseMtime: 111 },
  ]);

  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  const data = outcome.data;
  assert.equal(data.moved.length, 2);
  assert.deepEqual(movedInputs, [
    {
      gen: 8,
      dest: "归档",
      items: [
        { kind: "folder", path: "工作/项目", fingerprint: "fp-工作/项目" },
        { id: "n1", path: "工作/一.md", baseMtime: 111 },
      ],
    },
  ]);
  assert.equal(store.renamed.length, 1);
  assert.equal(store.renamed[0]!.previousPath, "工作/一.md");
  assert.equal(store.renamed[0]!.note.path, "归档/一.md");
  assert.deepEqual(store.invalidated, [["工作/一.md", "归档/一.md"]]);
});

test("moveItems 响应畸形、缺失或迟到时失败且不碰副本", async () => {
  const h = genHolder(5);
  const targets = [{ id: "n1", path: "工作/一.md", baseMtime: 111 }] as const;
  for (const data of [
    { moved: [] },
    { moved: [{ kind: "note", id: "n1", from: "工作/一.md", to: "归档/一.md" }] },
    { moved: [{ kind: "note", id: "n1", from: "工作/一.md", to: "归档/一.md", note: fakeNote("n2", "归档/一.md") }] },
    { moved: [{ kind: "folder", from: "工作/一.md", to: "归档/一.md", id: "x" }] },
    { moved: [{ kind: "folder", from: "工作/一.md", to: "归档/一.md", noop: true }] },
    { moved: [{ kind: "note", id: "n1", from: "../x", to: "归档/一.md", note: fakeNote("n1", "归档/一.md") }] },
  ]) {
    const store = depsOf();
    const directory = createDirectory(
      requestsOf({ moveItems: async () => ({ ok: true, data }) }).requests,
      store.deps,
      h.get,
    );
    assert.deepEqual(await directory.moveItems("归档", targets), GENERIC_FAILURE);
    assert.deepEqual(store.renamed, []);
    assert.deepEqual(store.invalidated, []);
  }
  const gate = deferred<Outcome<unknown>>();
  const directory = createDirectory(
    requestsOf({ moveItems: () => gate.promise }).requests,
    depsOf().deps,
    h.get,
  );
  const pending = directory.moveItems("归档", targets);
  h.set(6);
  gate.resolve({
    ok: true,
    data: {
      moved: [{ kind: "note", id: "n1", from: "工作/一.md", to: "归档/一.md", note: fakeNote("n1", "归档/一.md") }],
    },
  });
  assert.deepEqual(await pending, GENERIC_FAILURE);
  h.set(7);
  assert.deepEqual(await directory.moveItems("归档", []), GENERIC_FAILURE);
  const store = depsOf();
  const noPrint = createDirectory(requestsOf().requests, store.deps, h.get);
  assert.deepEqual(
    await noPrint.moveItems("归档", [{ kind: "folder", path: "工作/项目" }]),
    GENERIC_FAILURE,
  );
  assert.deepEqual(store.renamed, []);
  assert.deepEqual(store.invalidated, []);
});

test("copyItems 成功后新增副本并失效新路径；只含文件夹副本也可为空笔记", async () => {
  const h = genHolder(9);
  const store = depsOf();
  const { requests, copiedInputs } = requestsOf();
  const directory = createDirectory(requests, store.deps, h.get);

  const outcome = await directory.copyItems("归档", [
    { kind: "folder", path: "工作/项目" },
    { id: "n1", path: "工作/一.md", baseMtime: 111 },
  ]);
  assert.equal(outcome.ok, true);
  if (!outcome.ok) return;
  assert.deepEqual(outcome.data.folders, [{ from: "工作/项目", to: "归档/项目 (2)" }]);
  assert.equal(outcome.data.notes.length, 1);
  assert.equal(store.added.length, 1);
  assert.deepEqual(store.invalidated, [[outcome.data.notes[0]!.path]]);
  assert.deepEqual(copiedInputs, [
    {
      gen: 9,
      dest: "归档",
      items: [
        { kind: "folder", path: "工作/项目" },
        { id: "n1", path: "工作/一.md", baseMtime: 111 },
      ],
    },
  ]);

  const folderOnly = createDirectory(
    requestsOf({ copyItems: async () => ({ ok: true, data: { folders: [{ from: "工作/项目", to: "归档/项目" }], notes: [] } }) }).requests,
    depsOf().deps,
    h.get,
  );
  const folderOutcome = await folderOnly.copyItems("归档", [{ kind: "folder", path: "工作/项目" }]);
  assert.deepEqual(folderOutcome, {
    ok: true,
    data: { folders: [{ from: "工作/项目", to: "归档/项目" }], notes: [] },
  });
  for (const data of [
    { notes: [] },
    { folders: [{ from: "", to: "x" }], notes: [] },
    { notes: [{ ...fakeNote("x", "归档/x.md"), id: "" }] },
    { folders: "bad", notes: [] },
  ]) {
    const bad = createDirectory(
      requestsOf({ copyItems: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      h.get,
    );
    assert.deepEqual(
      await bad.copyItems("归档", [{ kind: "folder", path: "工作" }]),
      GENERIC_FAILURE,
    );
  }
});

test("renameFolder 成功后迁移夹内笔记并校验返回形状", async () => {
  const h = genHolder(4);
  const store = depsOf();
  const renamedNotes = [
    {
      kind: "folder",
      from: "工作/项目",
      to: "工作/项目2",
    },
    {
      kind: "note",
      id: "n1",
      from: "工作/项目/一.md",
      to: "工作/项目2/一.md",
      note: fakeNote("n1", "工作/项目2/一.md", 777),
    },
  ];
  const { requests, renamedInputs } = requestsOf({
    renameFolder: async (input) => {
      renamedInputs.push({ ...input });
      return { ok: true, data: { moved: renamedNotes } };
    },
  });
  const directory = createDirectory(requests, store.deps, h.get);
  const outcome = await directory.renameFolder("工作/项目", "项目2", "fp-project");
  assert.equal(outcome.ok, true);
  assert.equal(renamedInputs.length, 1);
  assert.deepEqual(renamedInputs[0], { path: "工作/项目", name: "项目2", fingerprint: "fp-project", gen: 4 });
  assert.equal(store.renamed.length, 1);
  assert.equal(store.renamed[0]!.previousPath, "工作/项目/一.md");
  assert.equal(store.renamed[0]!.note.path, "工作/项目2/一.md");
  assert.deepEqual(store.invalidated, [["工作/项目/一.md", "工作/项目2/一.md"]]);

  for (const data of [
    { moved: [] },
    { moved: [{ kind: "note", id: "n1", from: "a", to: "b", note: fakeNote("n1", "b") }] },
    { moved: [{ kind: "folder", from: "a", to: "b" }, { kind: "note", id: "n1", from: "a/x.md", to: "b/x.md" }] },
  ]) {
    const bad = createDirectory(
      requestsOf({ renameFolder: async () => ({ ok: true, data }) }).requests,
      depsOf().deps,
      h.get,
    );
    assert.deepEqual(await bad.renameFolder("a", "b", "fp"), GENERIC_FAILURE);
  }
  assert.deepEqual(await directory.renameFolder("", "b", "fp"), GENERIC_FAILURE);
  assert.deepEqual(await directory.renameFolder("工作", 1 as never, "fp"), GENERIC_FAILURE);
  assert.deepEqual(await directory.renameFolder("工作", "b", ""), GENERIC_FAILURE);
  assert.deepEqual(await directory.renameFolder("工作", "b", 1 as never), GENERIC_FAILURE);
});
