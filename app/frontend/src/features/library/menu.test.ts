import assert from "node:assert/strict";
import { test } from "node:test";
import type { NoteTarget } from "../../shared/types.ts";
import { LIBRARY_MENU_ITEMS, libraryMenuFor, libraryMenuPaths } from "./menu.ts";
import type { LibraryMenu } from "./menu.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";

const target: NoteTarget = { id: "n1", path: "工作/周一会议.md", baseMtime: 111 };

function pairs(menu: LibraryMenu): [string, string][] {
  return menu.groups.flatMap((group) => group.items.map((item) => [item.id, item.label] as [string, string]));
}

test("单篇笔记菜单：编辑 · 剪切 · 复制 │ 粘贴 · 移动到… · 复制到… │ 复制相对路径 · 在文件夹中显示 │ 删除", () => {
  const menu = libraryMenuFor({ kind: "note", target });

  assert.equal("title" in menu, false);
  assert.deepEqual(
    menu.groups.map((group) => group.items.map((item) => item.id)),
    [
      ["edit", "cut", "copy"],
      ["paste", "move-to", "copy-to"],
      ["copy-relative-path", "reveal"],
      ["delete"],
    ],
  );
  assert.deepEqual(menu.groups.map((group) => group.items.map((item) => item.label)), [
    ["编辑", "剪切", "复制"],
    ["粘贴", "移动到…", "复制到…"],
    ["复制相对路径", "在文件夹中显示"],
    ["删除"],
  ]);
  const paste = menu.groups[1]!.items[0]!;
  assert.equal(paste.disabled, true);
  assert.equal(menu.groups[0]!.items[2], LIBRARY_MENU_ITEMS.copy);
  assert.equal(menu.groups[0]!.items[1], LIBRARY_MENU_ITEMS.cut);
  assert.deepEqual(
    pairs(libraryMenuFor({ kind: "note", target }, { canPaste: true })).find(([id]) => id === "paste"),
    ["paste", "粘贴"],
  );
  assert.equal(
    libraryMenuFor({ kind: "note", target }, { canPaste: true }).groups[1]!.items[0]!.disabled,
    undefined,
  );
});

test("单个文件夹菜单：新建笔记 · 新建文件夹 │ 剪切 · 复制 · 粘贴 · 移动到… · 复制到… │ 重命名 · 复制相对路径 · 在文件夹中显示 │ 删除", () => {
  const menu = libraryMenuFor({ kind: "folder", path: "工作/会议记录" });

  assert.equal("title" in menu, false);
  assert.deepEqual(
    menu.groups.map((group) => group.items.map((item) => [item.id, item.label])),
    [
      [
        ["new-note", "新建笔记"],
        ["new-folder", "新建文件夹"],
      ],
      [
        ["cut", "剪切"],
        ["copy", "复制"],
        ["paste", "粘贴"],
        ["move-to", "移动到…"],
        ["copy-to", "复制到…"],
      ],
      [
        ["rename", "重命名"],
        ["copy-relative-path", "复制相对路径"],
        ["reveal", "在文件夹中显示"],
      ],
      [["delete", "删除"]],
    ],
  );
  assert.equal(menu.groups[1]!.items[0]!.disabled, undefined);
  assert.equal(menu.groups[1]!.items[1]!.disabled, undefined);
  assert.equal(menu.groups[1]!.items[2]!.disabled, true);
  assert.equal(
    libraryMenuFor({ kind: "folder", path: "工作/会议记录" }, { canPaste: true }).groups[1]!.items[2]!.disabled,
    undefined,
  );
  assert.doesNotMatch(
    menu.groups
      .flatMap((group) => group.items)
      .map((item) => item.label)
      .join(" "),
    /\d/,
  );
});

test("空白区域菜单：新建 · 粘贴 │ 全选 · 全部折叠/展开 · 刷新排序 │ 打开工作区文件夹", () => {
  const menu = libraryMenuFor({ kind: "blank" });

  assert.equal("title" in menu, false);
  assert.deepEqual(
    menu.groups.map((group) => group.items.map((item) => [item.id, item.label])),
    [
      [
        ["new-note", "新建笔记"],
        ["new-folder", "新建文件夹"],
      ],
      [["paste", "粘贴"]],
      [
        ["select-all", "全选"],
        ["toggle-folders", "全部折叠"],
        ["refresh-order", "刷新排序"],
      ],
      [["open-workspace-folder", "打开工作区文件夹"]],
    ],
  );
  assert.equal(menu.groups[1]!.items[0]!.disabled, true);
  const withClipboard = libraryMenuFor({ kind: "blank" }, { canPaste: true });
  assert.equal(withClipboard.groups[1]!.items[0]!.disabled, undefined);

  // 全部折叠后同一项改为「全部展开」；没有文件夹时不显示展开/折叠项；没有可见行时全选置灰。
  const allCollapsed = libraryMenuFor(
    { kind: "blank" },
    { canPaste: true, allCollapsed: true, hasFolders: true, canSelectAll: false },
  );
  assert.deepEqual(
    allCollapsed.groups[2]!.items.map((item) => [item.id, item.label, item.icon, item.disabled]),
    [
      ["select-all", "全选", "selectAll", true],
      ["toggle-folders", "全部展开", "expand", undefined],
      ["refresh-order", "刷新排序", "refresh", undefined],
    ],
  );
  const noFolders = libraryMenuFor({ kind: "blank" }, { hasFolders: false });
  assert.deepEqual(
    noFolders.groups[2]!.items.map((item) => item.id),
    ["select-all", "refresh-order"],
  );
});

test("多选菜单：不设标题或数量；三类多选都有剪切/复制/移动到/复制到/复制相对路径/删除，没有粘贴", () => {
  const noteA = noteSelectionItem({ id: "n1", path: "工作/周一会议.md" });
  const noteB = noteSelectionItem({ id: "n2", path: "学习/Go.md" });
  const folder = folderSelectionItem("工作/会议记录");

  for (const items of [
    [noteA, noteB],
    [folder, folderSelectionItem("学习")],
    [noteA, folder, noteB],
  ]) {
    const menu = libraryMenuFor({ kind: "multi", items }, { canPaste: true });
    assert.equal("title" in menu, false);
    assert.deepEqual(
      menu.groups.map((group) => group.items.map((item) => [item.id, item.label])),
      [
        [
          ["cut", "剪切"],
          ["copy", "复制"],
          ["move-to", "移动到…"],
          ["copy-to", "复制到…"],
        ],
        [["copy-relative-path", "复制相对路径"]],
        [["delete-many", "删除"]],
      ],
    );
    const itemsAll = menu.groups.flatMap((group) => group.items);
    assert.equal(itemsAll.some((item) => item.id === "paste"), false);
    assert.doesNotMatch(
      itemsAll.map((item) => item.label).join(" "),
      /\d/,
    );
  }

  const singleFolder = libraryMenuFor({ kind: "multi", items: [folder] });
  assert.deepEqual(pairs(singleFolder), [
    ["cut", "剪切"],
    ["copy", "复制"],
    ["move-to", "移动到…"],
    ["copy-to", "复制到…"],
    ["copy-relative-path", "复制相对路径"],
  ]);

  const mixedLabels = libraryMenuFor({ kind: "multi", items: [noteA, folder, noteB] })
    .groups.flatMap((group) => group.items.map((item) => item.label));
  assert.deepEqual(mixedLabels, ["剪切", "复制", "移动到…", "复制到…", "复制相对路径", "删除"]);
});

test("剪切与复制菜单：笔记/文件夹/多选都有剪切；空白与筛选空白没有剪切；粘贴按剪贴板状态启用", () => {
  const contexts: Parameters<typeof libraryMenuFor>[0][] = [
    { kind: "note", target },
    { kind: "folder", path: "工作/会议记录" },
    { kind: "blank" },
    { kind: "blank", filtered: true },
    {
      kind: "multi",
      items: [
        noteSelectionItem({ id: "n1", path: "工作/周一会议.md" }),
        noteSelectionItem({ id: "n2", path: "学习/Go.md" }),
      ],
    },
    { kind: "multi", items: [folderSelectionItem("工作")] },
    {
      kind: "multi",
      items: [
        noteSelectionItem({ id: "n1", path: "工作/周一会议.md" }),
        folderSelectionItem("工作"),
      ],
    },
  ];
  for (const context of contexts) {
    const menu = libraryMenuFor(context, { canPaste: true });
    const items = menu.groups.flatMap((group) => group.items);
    const ids = items.map((item) => item.id);
    const labels = items.map((item) => item.label);
    const blank = context.kind === "blank";
    const filteredBlank = context.kind === "blank" && context.filtered === true;
    assert.equal(ids.includes("cut"), !blank);
    assert.equal(labels.includes("剪切"), !blank);
    assert.equal(
      labels.filter((label) => label === "复制").length,
      context.kind === "blank" ? 0 : 1,
    );
    if (context.kind === "multi" || filteredBlank) {
      assert.equal(labels.includes("粘贴"), false);
    } else if (!blank) {
      assert.equal(labels.includes("粘贴"), true);
      assert.equal(items.find((item) => item.id === "paste")?.disabled, undefined);
    } else {
      assert.equal(items.find((item) => item.id === "paste")?.disabled, undefined);
    }
  }
  const withoutClipboard = libraryMenuFor({ kind: "folder", path: "工作" });
  assert.equal(withoutClipboard.groups[1]!.items.find((item) => item.id === "paste")?.disabled, true);
});

test("多选删除是固定动作词「删除」，不随选中篇数带数字；单篇笔记仍只有单个删除", () => {
  const notes = [1, 2, 3].map((index) =>
    noteSelectionItem({ id: `n${index}`, path: `笔记${index}.md` }),
  );
  const menu = libraryMenuFor({ kind: "multi", items: notes });
  assert.deepEqual(menu.groups.at(-1)?.items.map((item) => [item.id, item.label]), [
    ["delete-many", "删除"],
  ]);
  const two = libraryMenuFor({ kind: "multi", items: notes.slice(0, 2) });
  assert.deepEqual(two.groups.at(-1)?.items.map((item) => [item.id, item.label]), [
    ["delete-many", "删除"],
  ]);
  assert.deepEqual(
    libraryMenuFor({ kind: "note", target }).groups.at(-1)?.items.map((item) => item.id),
    ["delete"],
  );
});

test("空多选菜单没有分组", () => {
  assert.deepEqual(libraryMenuFor({ kind: "multi", items: [] }).groups, []);
});

test("菜单项带白名单图标：同动作跨对象一致，图标不改变标签、顺序与分组", () => {
  const iconPairs = (menu: LibraryMenu) =>
    menu.groups.flatMap((group) => group.items.map((item) => [item.id, item.icon]));

  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "note", target })), [
    ["edit", "edit"],
    ["cut", "scissors"],
    ["copy", "copy"],
    ["paste", "paste"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["copy-relative-path", "link"],
    ["reveal", "folderOpen"],
    ["delete", "trash"],
  ]);
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "folder", path: "工作/会议记录" })), [
    ["new-note", "note"],
    ["new-folder", "folder"],
    ["cut", "scissors"],
    ["copy", "copy"],
    ["paste", "paste"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["rename", "edit"],
    ["copy-relative-path", "link"],
    ["reveal", "folderOpen"],
    ["delete", "trash"],
  ]);
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "blank" })), [
    ["new-note", "note"],
    ["new-folder", "folder"],
    ["paste", "paste"],
    ["select-all", "selectAll"],
    ["toggle-folders", "collapse"],
    ["refresh-order", "refresh"],
    ["open-workspace-folder", "folderOpen"],
  ]);
  assert.deepEqual(
    iconPairs(libraryMenuFor({ kind: "blank" }, { allCollapsed: true })),
    [
      ["new-note", "note"],
      ["new-folder", "folder"],
      ["paste", "paste"],
      ["select-all", "selectAll"],
      ["toggle-folders", "expand"],
      ["refresh-order", "refresh"],
      ["open-workspace-folder", "folderOpen"],
    ],
  );
  const whitelist = new Set([
    "edit",
    "copy",
    "paste",
    "scissors",
    "selectAll",
    "expand",
    "collapse",
    "refresh",
    "link",
    "folderOpen",
    "trash",
    "note",
    "folder",
  ]);
  for (const menu of [
    libraryMenuFor({ kind: "note", target }),
    libraryMenuFor({ kind: "folder", path: "工作" }),
    libraryMenuFor({ kind: "blank" }),
  ]) {
    for (const item of menu.groups.flatMap((group) => group.items)) {
      assert.equal(whitelist.has(item.icon), true, item.label);
    }
  }

  const noteA = noteSelectionItem({ id: "n1", path: "工作/周一会议.md" });
  const noteB = noteSelectionItem({ id: "n2", path: "学习/Go.md" });
  const folder = folderSelectionItem("工作/会议记录");
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "multi", items: [noteA, noteB] })), [
    ["cut", "scissors"],
    ["copy", "copy"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["copy-relative-path", "link"],
    ["delete-many", "trash"],
  ]);
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "multi", items: [folder] })), [
    ["cut", "scissors"],
    ["copy", "copy"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["copy-relative-path", "link"],
  ]);
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "multi", items: [folder, folderSelectionItem("学习")] })), [
    ["cut", "scissors"],
    ["copy", "copy"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["copy-relative-path", "link"],
    ["delete-many", "trash"],
  ]);
  assert.deepEqual(iconPairs(libraryMenuFor({ kind: "multi", items: [noteA, folder, noteB] })), [
    ["cut", "scissors"],
    ["copy", "copy"],
    ["move-to", "folder"],
    ["copy-to", "copy"],
    ["copy-relative-path", "link"],
    ["delete-many", "trash"],
  ]);
});

test("菜单对象对应的库根相对路径：单对象一条，多选按选中顺序多行，空白没有", () => {
  assert.deepEqual(libraryMenuPaths({ kind: "note", target }), ["工作/周一会议.md"]);
  assert.deepEqual(libraryMenuPaths({ kind: "folder", path: "工作/会议记录" }), ["工作/会议记录"]);
  assert.deepEqual(libraryMenuPaths({ kind: "blank" }), []);
  assert.deepEqual(
    libraryMenuPaths({
      kind: "multi",
      items: [
        folderSelectionItem("工作"),
        noteSelectionItem({ id: "n1", path: "工作/周一会议.md" }),
        noteSelectionItem({ id: "n2", path: "根.md" }),
      ],
    }),
    ["工作", "工作/周一会议.md", "根.md"],
  );
});

test("筛选结果的空白菜单不提供新建、粘贴或目录结构动作，只保留全选与打开工作区文件夹", () => {
  const menu = libraryMenuFor({ kind: "blank", filtered: true }, { canPaste: true });
  assert.equal("title" in menu, false);
  assert.deepEqual(
    menu.groups.map((group) => group.items.map((item) => [item.id, item.label])),
    [
      [["select-all", "全选"]],
      [["open-workspace-folder", "打开工作区文件夹"]],
    ],
  );
  assert.equal(menu.groups[0]!.items[0]!.disabled, undefined);
  const empty = libraryMenuFor(
    { kind: "blank", filtered: true },
    { canPaste: true, canSelectAll: false },
  );
  assert.equal(empty.groups[0]!.items[0]!.disabled, true);
  const labels = menu.groups.flatMap((group) => group.items.map((item) => item.label));
  assert.equal(labels.includes("剪切"), false);
  assert.equal(labels.includes("粘贴"), false);
  assert.equal(labels.includes("刷新排序"), false);
});
