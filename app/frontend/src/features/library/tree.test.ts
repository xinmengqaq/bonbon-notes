import assert from "node:assert/strict";
import { test } from "node:test";
import { createCache } from "../../api/cache.ts";
import type { ListData, Note } from "../../shared/types.ts";
import { createLibraryStore } from "./store.ts";
import {
  MAX_TREE_INDENT,
  ROOT_LOCATION_LABEL,
  buildTree,
  collectFolderPaths,
  expandAncestors,
  folderAncestorsOf,
  folderChoices,
  folderLabelOf,
  folderPathLabel,
  treeIndentOf,
} from "./tree.ts";
import type { TreeRow } from "./tree.ts";

const NOW = new Date(2026, 11, 20, 12, 0, 0);

function flat(path: string): { path: string } {
  return { path };
}

function folderRows(rows: TreeRow<{ path: string }>[]) {
  return rows.flatMap((row) => (row.kind === "folder" ? [row] : []));
}

function noteRows(rows: TreeRow<{ path: string }>[]) {
  return rows.flatMap((row) => (row.kind === "note" ? [row] : []));
}

function note(path: string, updated = new Date(2026, 11, 1, 9).toISOString()): Note {
  return {
    id: `id-${path}`,
    path,
    title: path,
    tags: [],
    body: "",
    created: updated,
    updated,
    mtime: 111,
  };
}

function cacheOf(notes: Note[]) {
  return createCache(
    async (): Promise<{ ok: true; data: ListData }> => ({ ok: true, data: { gen: 1, notes } }),
    () => 1,
  );
}

function pathsOf(store: ReturnType<typeof createLibraryStore>): string[] {
  const view = store.get();
  return view.status === "ready" ? view.rows.map((row) => row.path) : [];
}

test("按目录派生可见行：文件夹在前、根目录笔记在后、保留目录内平铺次序", () => {
  const rows = buildTree(
    [
      flat("项目/第2章/笔记.md"),
      flat("根二.md"),
      flat("项目/第10章/笔记.md"),
      flat("项目/第1章/笔记.md"),
      flat("项目/根笔记.md"),
      flat("根一.md"),
    ],
    new Set(),
  );

  assert.deepEqual(
    rows.map((row) => (row.kind === "folder" ? `folder:${row.path}` : row.row.path)),
    [
      "folder:项目",
      "folder:项目/第1章",
      "项目/第1章/笔记.md",
      "folder:项目/第2章",
      "项目/第2章/笔记.md",
      "folder:项目/第10章",
      "项目/第10章/笔记.md",
      "项目/根笔记.md",
      "根二.md",
      "根一.md",
    ],
  );

  const folders = folderRows(rows);
  assert.equal(folders[0]?.depth, 0);
  assert.equal(folders[1]?.depth, 1);
  assert.equal(folders.every((folder) => folder.expanded), true);
  assert.equal(folders.every((folder) => folder.name === folder.path.split("/").at(-1)), true);

  const notes = noteRows(rows);
  assert.equal(notes.find((row) => row.row.path === "项目/根笔记.md")?.depth, 1);
  assert.equal(notes.find((row) => row.row.path === "项目/第1章/笔记.md")?.depth, 2);
  assert.equal(notes.find((row) => row.row.path === "根二.md")?.depth, 0);
  assert.deepEqual(
    collectFolderPaths(["项目/第2章/笔记.md", "根.md"]).sort(),
    ["项目", "项目/第2章"],
  );
});

test("同级文件夹按名称自然排序，数字按数值比较", () => {
  const rows = buildTree(
    [
      flat("第10章/a.md"),
      flat("第2章/a.md"),
      flat("第1章/a.md"),
      flat("folder10/a.md"),
      flat("folder2/a.md"),
    ],
    new Set(),
  );
  const names = folderRows(rows).map((folder) => folder.name);
  assert.deepEqual(
    names.filter((name) => name.startsWith("第")),
    ["第1章", "第2章", "第10章"],
  );
  assert.deepEqual(
    names.filter((name) => name.startsWith("folder")),
    ["folder2", "folder10"],
  );
});

test("包含关系按目录段判断：工作 与 工作备份 不是父子", () => {
  const source = [flat("工作/a.md"), flat("工作备份/b.md"), flat("根.md")];
  const rows = buildTree(source, new Set());
  const folders = folderRows(rows);

  assert.deepEqual(folders.map((folder) => folder.path).sort(), ["工作", "工作备份"]);
  assert.equal(folders.every((folder) => folder.expanded), true);
  assert.deepEqual(folderAncestorsOf("工作/a.md"), ["工作"]);
  assert.deepEqual(folderAncestorsOf("工作备份/b.md"), ["工作备份"]);
  assert.equal(folderAncestorsOf("工作备份/b.md").includes("工作"), false);

  const notes = noteRows(rows);
  assert.deepEqual(notes.map((row) => row.row.path).sort(), ["工作/a.md", "工作备份/b.md", "根.md"]);
  assert.equal(notes.find((row) => row.row.path === "根.md")?.depth, 0);
  assert.equal(notes.find((row) => row.row.path === "工作/a.md")?.depth, 1);
  assert.equal(notes.find((row) => row.row.path === "工作备份/b.md")?.depth, 1);

  const folded = buildTree(source, new Set(["工作"]));
  assert.equal(folderRows(folded).find((folder) => folder.path === "工作")?.expanded, false);
  const foldedNotes = noteRows(folded).map((row) => row.row.path);
  assert.equal(foldedNotes.includes("工作/a.md"), false);
  assert.equal(foldedNotes.includes("工作备份/b.md"), true);
});

test("折叠后子目录与笔记不在可见行，文件夹行仍保留", () => {
  const source = [flat("工作/会议/周会.md"), flat("工作/直接.md"), flat("根.md")];

  const folded = buildTree(source, new Set(["工作", "工作/会议"]));
  assert.equal(folderRows(folded).length, 1);
  assert.equal(folderRows(folded)[0]?.path, "工作");
  assert.equal(folderRows(folded)[0]?.expanded, false);
  assert.deepEqual(
    noteRows(folded).map((row) => row.row.path),
    ["根.md"],
  );

  const foldedChild = buildTree(source, new Set(["工作/会议"]));
  assert.deepEqual(
    folderRows(foldedChild).map((row) => [row.path, row.expanded]),
    [
      ["工作", true],
      ["工作/会议", false],
    ],
  );
  assert.deepEqual(
    noteRows(foldedChild).map((row) => row.row.path),
    ["工作/直接.md", "根.md"],
  );
});

test("reveal 展开目标笔记的祖先，保留其他折叠并递增定位序号", async () => {
  const collapsed = new Set(["工作", "工作/会议", "工作备份"]);
  assert.deepEqual(folderAncestorsOf("工作/会议/周会.md"), ["工作", "工作/会议"]);
  assert.deepEqual([...expandAncestors(collapsed, "工作/会议/周会.md")].sort(), ["工作备份"]);

  const store = createLibraryStore(
    cacheOf([note("工作/会议/周会.md"), note("工作备份/旧.md")]),
    () => NOW,
  );
  await store.load();
  assert.equal(store.treeState().collapsed.size, 0);
  assert.equal(store.treeState().reveal, null);

  store.collapseAll();
  assert.deepEqual(
    [...store.treeState().collapsed].sort(),
    ["工作", "工作/会议", "工作备份"].sort(),
  );

  store.reveal("工作/会议/周会.md");
  const first = store.treeState();
  assert.equal(first.reveal?.path, "工作/会议/周会.md");
  assert.equal(first.reveal?.seq, 1);
  assert.deepEqual([...first.collapsed], ["工作备份"]);

  store.reveal("工作/会议/周会.md");
  assert.equal(store.treeState().reveal?.seq, 2);
  assert.equal(store.treeState().reveal?.path, "工作/会议/周会.md");

  const view = store.get();
  assert.equal(view.status, "ready");
  if (view.status === "ready") {
    const visibleRows = buildTree(view.rows, first.collapsed);
    assert.equal(
      noteRows(visibleRows).some((row) => row.row.path === "工作/会议/周会.md"),
      true,
    );
    assert.equal(
      noteRows(visibleRows).some((row) => row.row.path === "工作备份/旧.md"),
      false,
    );
  }
});

test("折叠与定位不改整库平铺顺序；筛选提示给所属目录，缩进有视觉上限", async () => {
  const source = [
    note("工作/会议/周会.md", new Date(2026, 11, 10, 9).toISOString()),
    note("根.md", new Date(2026, 11, 11, 9).toISOString()),
    note("工作/直接.md", new Date(2026, 11, 9, 9).toISOString()),
  ];
  const store = createLibraryStore(cacheOf(source), () => NOW);
  await store.load();
  const flatBefore = pathsOf(store);

  store.toggle("工作");
  assert.equal(store.treeState().collapsed.has("工作"), true);
  store.collapseAll();
  store.reveal("工作/会议/周会.md");
  assert.deepEqual(pathsOf(store), flatBefore);

  store.toggle("工作");
  assert.equal(store.treeState().collapsed.has("工作"), true);
  store.expandAll();
  assert.equal(store.treeState().collapsed.size, 0);

  assert.equal(folderLabelOf("工作/会议/周会.md"), "工作 / 会议");
  assert.equal(folderLabelOf("根.md"), "");
  assert.equal(treeIndentOf(0), 0);
  assert.equal(treeIndentOf(2), 2);
  assert.equal(treeIndentOf(MAX_TREE_INDENT + 4), MAX_TREE_INDENT);

  // 换库后的新 store 是全新的会话：首次载入全部展开、没有遗留定位请求。
  const other = createLibraryStore(cacheOf([note("学习/Go.md")]), () => NOW);
  await other.load();
  assert.equal(other.treeState().collapsed.size, 0);
  assert.equal(other.treeState().reveal, null);
});

test("可信目录枚举的空文件夹作为普通文件夹显示：顶层与嵌套照常排序，不显示数量", () => {
  const rows = buildTree(
    [flat("work/meeting/week.md"), flat("root.md")],
    new Set(),
    ["archive", "work", "work/empty", "work/meeting"],
  );
  assert.deepEqual(
    rows.map((row) => (row.kind === "folder" ? `folder:${row.path}` : row.row.path)),
    [
      "folder:archive",
      "folder:work",
      "folder:work/empty",
      "folder:work/meeting",
      "work/meeting/week.md",
      "root.md",
    ],
  );
  const empty = folderRows(rows).find((folder) => folder.path === "work/empty");
  assert.deepEqual(empty, {
    kind: "folder",
    path: "work/empty",
    name: "empty",
    depth: 1,
    expanded: true,
  });
  const archive = folderRows(rows).find((folder) => folder.path === "archive");
  assert.equal(archive?.depth, 0);
  // 没有笔记的文件夹行同样没有数量或其他统计字段。
  assert.equal("count" in (archive as object), false);
});

test("只含可信目录枚举子目录的树：折叠隐藏子文件夹，全部折叠包含空文件夹", () => {
  const folders = ["work", "work/empty", "archive"];
  const rows = buildTree<{ path: string }>([], new Set(["work"]), folders);
  assert.deepEqual(
    rows.map((row) => (row.kind === "folder" ? `folder:${row.path}` : row.row.path)),
    ["folder:archive", "folder:work"],
  );
  assert.deepEqual(
    buildTree<{ path: string }>([], new Set(), folders).map((row) =>
      row.kind === "folder" ? `folder:${row.path}` : row.row.path,
    ),
    ["folder:archive", "folder:work", "folder:work/empty"],
  );
  assert.deepEqual(
    collectFolderPaths(["work/meeting/week.md"], folders).sort(),
    ["archive", "work", "work/empty", "work/meeting"],
  );
});

test("位置选项：根目录在最前，文件夹按显示路径自然排序并显示 工作 / 会议记录", () => {
  assert.equal(folderPathLabel(""), ROOT_LOCATION_LABEL);
  assert.equal(folderPathLabel("工作"), "工作");
  assert.equal(folderPathLabel("工作/会议记录"), "工作 / 会议记录");
  assert.deepEqual(folderChoices(["b/sub", "b", "a", "folder10", "folder2"]), [
    { value: "", label: ROOT_LOCATION_LABEL },
    { value: "a", label: "a" },
    { value: "b", label: "b" },
    { value: "b/sub", label: "b / sub" },
    { value: "folder2", label: "folder2" },
    { value: "folder10", label: "folder10" },
  ]);
});
