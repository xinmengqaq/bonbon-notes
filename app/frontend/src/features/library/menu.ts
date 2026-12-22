/*
 * 目录菜单的纯逻辑：按右键对象组合菜单项与顺序，不读 DOM、不调后端；
 * 动作执行与确认弹窗归根层 app-actions，目录空白处的选择/展开折叠/刷新由目录组件本地执行。
 * 复制/剪切只写入会话剪贴板，粘贴按剪贴板的复制/剪切走复制或移动；菜单不设标题或数量，
 * 动作文字只用 Windows 习惯的动作词，粘贴没有可粘贴对象时置灰。
 */
import type { NoteTarget } from "../../shared/types.ts";
import type { IconName } from "../../ui-kit/index.ts";
import { libraryOperationsFor } from "./operations.ts";
import type { SelectionItem } from "./selection.ts";

/** 目录右键与笔记行「更多」共用的动作 ID；执行入口在根层 app-actions。 */
export type LibraryMenuActionId =
  | "new-note"
  | "new-folder"
  | "edit"
  | "cut"
  | "copy"
  | "paste"
  | "move-to"
  | "copy-to"
  | "rename"
  | "copy-relative-path"
  | "reveal"
  | "delete"
  | "delete-many"
  | "select-all"
  | "toggle-folders"
  | "refresh-order"
  | "open-workspace-folder";

export interface LibraryMenuItem {
  readonly id: LibraryMenuActionId;
  readonly label: string;
  /** ui-kit 图标白名单名字；菜单项左侧固定列显示，不进入可访问名称。 */
  readonly icon: IconName;
  /** 右侧弱化的快捷键提示；没有已上线快捷键的操作不传。 */
  readonly shortcut?: string;
  /** 当前选择下暂不可用（如剪贴板没有内容时的粘贴）；菜单项保留但不可点。 */
  readonly disabled?: boolean;
}

export interface LibraryMenuGroup {
  readonly items: readonly LibraryMenuItem[];
}

export interface LibraryMenu {
  readonly groups: readonly LibraryMenuGroup[];
}

/** 右键命中的对象：笔记保留打开菜单时的目标快照，文件夹用库根相对路径，空白代表根目录，多选带选中快照。 */
export type LibraryMenuTarget =
  | { kind: "note"; target: NoteTarget }
  | { kind: "folder"; path: string }
  /** 筛选结果的空白区域不提供新建与粘贴（§8：不承担目录结构管理）；普通树空白代表根目录。 */
  | { kind: "blank"; filtered?: boolean }
  | { kind: "multi"; items: readonly SelectionItem[] };

export interface LibraryMenuOptions {
  /** 会话剪贴板是否有可粘贴对象（同一工作区代际）；缺省按没有处理。 */
  readonly canPaste?: boolean;
  /** 树模式当前是否全部折叠，决定空白菜单显示「全部展开」还是「全部折叠」；缺省按未全部折叠。 */
  readonly allCollapsed?: boolean;
  /** 树模式是否有可展开/折叠的文件夹；缺省按有处理，实际目录按当前树传入。 */
  readonly hasFolders?: boolean;
  /** 当前是否有可见行可供全选；缺省按有处理，实际目录按当前可见行传入。 */
  readonly canSelectAll?: boolean;
}

/** 菜单项定义；label 与根层动作表保持一致。 */
export const LIBRARY_MENU_ITEMS = {
  newNote: { id: "new-note", label: "新建笔记", icon: "note" },
  newFolder: { id: "new-folder", label: "新建文件夹", icon: "folder" },
  edit: { id: "edit", label: "编辑", icon: "edit" },
  cut: { id: "cut", label: "剪切", icon: "scissors" },
  copy: { id: "copy", label: "复制", icon: "copy" },
  paste: { id: "paste", label: "粘贴", icon: "paste" },
  moveTo: { id: "move-to", label: "移动到…", icon: "folder" },
  copyTo: { id: "copy-to", label: "复制到…", icon: "copy" },
  rename: { id: "rename", label: "重命名", icon: "edit" },
  copyRelativePath: { id: "copy-relative-path", label: "复制相对路径", icon: "link" },
  reveal: { id: "reveal", label: "在文件夹中显示", icon: "folderOpen" },
  remove: { id: "delete", label: "删除", icon: "trash" },
  selectAll: { id: "select-all", label: "全选", icon: "selectAll" },
  expandAll: { id: "toggle-folders", label: "全部展开", icon: "expand" },
  collapseAll: { id: "toggle-folders", label: "全部折叠", icon: "collapse" },
  refreshOrder: { id: "refresh-order", label: "刷新排序", icon: "refresh" },
  openWorkspaceFolder: { id: "open-workspace-folder", label: "打开工作区文件夹", icon: "folderOpen" },
} as const satisfies Record<string, LibraryMenuItem>;

/**
 * 单对象与多选菜单（按 §5.1 的分组）：
 * - 单篇笔记：编辑 · 剪切 · 复制 │ 粘贴 · 移动到… · 复制到… │ 复制相对路径 · 在文件夹中显示 │ 删除
 * - 单个文件夹：新建笔记 · 新建文件夹 │ 剪切 · 复制 · 粘贴 · 移动到… · 复制到… │ 重命名 · 复制相对路径 · 在文件夹中显示 │ 删除
 * - 空白区域（树）：新建笔记 · 新建文件夹 │ 粘贴 │ 全选 · 全部展开/折叠 · 刷新排序 │ 打开工作区文件夹
 * - 空白区域（筛选）：全选 │ 打开工作区文件夹（不提供新建、粘贴或目录结构动作）
 * - 多选：剪切 · 复制 · 移动到… · 复制到… │ 复制相对路径 │ 删除（不设标题、数量或粘贴目标猜测）
 * 剪切/复制只缓存到会话剪贴板，不直接在磁盘上改动。
 */
export function libraryMenuFor(
  target: LibraryMenuTarget,
  options: LibraryMenuOptions = {},
): LibraryMenu {
  const paste: LibraryMenuItem = {
    ...LIBRARY_MENU_ITEMS.paste,
    ...(options.canPaste === true ? {} : { disabled: true }),
  };
  if (target.kind === "note") {
    return {
      groups: [
        { items: [LIBRARY_MENU_ITEMS.edit, LIBRARY_MENU_ITEMS.cut, LIBRARY_MENU_ITEMS.copy] },
        { items: [paste, LIBRARY_MENU_ITEMS.moveTo, LIBRARY_MENU_ITEMS.copyTo] },
        { items: [LIBRARY_MENU_ITEMS.copyRelativePath, LIBRARY_MENU_ITEMS.reveal] },
        { items: [LIBRARY_MENU_ITEMS.remove] },
      ],
    };
  }
  if (target.kind === "folder") {
    return {
      groups: [
        { items: [LIBRARY_MENU_ITEMS.newNote, LIBRARY_MENU_ITEMS.newFolder] },
        {
          items: [
            LIBRARY_MENU_ITEMS.cut,
            LIBRARY_MENU_ITEMS.copy,
            paste,
            LIBRARY_MENU_ITEMS.moveTo,
            LIBRARY_MENU_ITEMS.copyTo,
          ],
        },
        {
          items: [
            LIBRARY_MENU_ITEMS.rename,
            LIBRARY_MENU_ITEMS.copyRelativePath,
            LIBRARY_MENU_ITEMS.reveal,
          ],
        },
        { items: [LIBRARY_MENU_ITEMS.remove] },
      ],
    };
  }
  if (target.kind === "multi") {
    if (target.items.length === 0) {
      return { groups: [] };
    }
    const operations = libraryOperationsFor(target.items);
    const deleteAction = operations.actions.find((action) => action.id === "delete");
    const groups: LibraryMenuGroup[] = [];
    groups.push({
      items: [
        LIBRARY_MENU_ITEMS.cut,
        LIBRARY_MENU_ITEMS.copy,
        LIBRARY_MENU_ITEMS.moveTo,
        LIBRARY_MENU_ITEMS.copyTo,
      ],
    });
    groups.push({ items: [LIBRARY_MENU_ITEMS.copyRelativePath] });
    if (deleteAction !== undefined) {
      groups.push({
        items: [{ ...LIBRARY_MENU_ITEMS.remove, id: "delete-many", label: deleteAction.label }],
      });
    }
    return { groups };
  }
  const selectAll: LibraryMenuItem = {
    ...LIBRARY_MENU_ITEMS.selectAll,
    ...(options.canSelectAll === false ? { disabled: true } : {}),
  };
  if (target.kind === "blank" && target.filtered === true) {
    return {
      groups: [{ items: [selectAll] }, { items: [LIBRARY_MENU_ITEMS.openWorkspaceFolder] }],
    };
  }
  const treeActions: LibraryMenuItem[] = [selectAll];
  if (options.hasFolders !== false) {
    treeActions.push(
      options.allCollapsed === true ? LIBRARY_MENU_ITEMS.expandAll : LIBRARY_MENU_ITEMS.collapseAll,
    );
  }
  treeActions.push(LIBRARY_MENU_ITEMS.refreshOrder);
  return {
    groups: [
      { items: [LIBRARY_MENU_ITEMS.newNote, LIBRARY_MENU_ITEMS.newFolder] },
      { items: [paste] },
      { items: treeActions },
      { items: [LIBRARY_MENU_ITEMS.openWorkspaceFolder] },
    ],
  };
}

/** 菜单对象对应的库根相对路径（多行复制的顺序就是菜单打开时的选中顺序）。 */
export function libraryMenuPaths(context: LibraryMenuTarget): string[] {
  if (context.kind === "note") {
    return [context.target.path];
  }
  if (context.kind === "folder") {
    return [context.path];
  }
  if (context.kind === "multi") {
    return context.items.map((item) => item.path);
  }
  return [];
}
