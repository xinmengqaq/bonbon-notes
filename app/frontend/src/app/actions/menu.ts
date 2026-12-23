import { libraryMenuPaths } from "../../features/library/menu.ts";
import type { LibraryMenuActionId, LibraryMenuTarget } from "../../features/library/menu.ts";
import { libraryOperationsFor } from "../../features/library/operations.ts";
import { folderSelectionItem, noteSelectionItem } from "../../features/library/selection.ts";
import type { SelectionItem } from "../../features/library/selection.ts";
import type { TransferOp } from "../../features/library/transfer.ts";
import { parentDirOf } from "../../features/library/tree.ts";
import type { ActionTable } from "../../features/shell/actions.ts";
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { NoteActionContext, ReportFailure } from "./notes.ts";

export interface LibraryMenuDeps {
  api: {
    revealItem(path: string): Promise<Outcome<unknown>>;
    openWorkspaceFolder(): Promise<Outcome<unknown>>;
  };
  actions: Pick<ActionTable<NoteActionContext>, "run">;
  reportFailure: ReportFailure;
  /** 把库根相对路径文本写入系统文本剪贴板；失败（拒绝/抛错）按反馈出口报告。 */
  writeClipboard(text: string): Promise<void> | void;
  /** 文件夹或多选删除：回传菜单打开时捕获的选择快照，由根层检查/确认后提交。 */
  requestDeleteSelection?(items: readonly SelectionItem[]): void;
  /** 复制：把菜单捕获的选择写入会话剪贴板，不直接创建文件。 */
  requestCopy?(items: readonly SelectionItem[]): void;
  /** 剪切：把菜单捕获的选择写入会话剪贴板并显示待移动状态，不立即改盘。 */
  requestCut?(items: readonly SelectionItem[]): void;
  /** 粘贴：把剪贴板对象按复制/剪切复制或移动到目标目录（"" 为根目录）。 */
  requestPaste?(dest: string): void;
  /** 文件夹/空白右键新建笔记：回传明确目标目录（"" 为根目录）。 */
  requestCreateNote?(dir: string): void;
  /** 文件夹/空白右键新建文件夹：回传明确父目录（"" 为根目录）。 */
  requestCreateFolder?(parent: string): void;
  /** 移动到…/复制到…：回传操作与菜单打开时的对象快照，由根层打开目录选择窗口。 */
  requestTransfer?(op: TransferOp, items: readonly SelectionItem[]): void;
  /** 文件夹「重命名」：回传文件夹路径，由根层进入行内编辑。 */
  requestFolderRename?(path: string): void;
}

/** 菜单对象转成移动/复制来源快照：仅笔记、单个文件夹或多选。 */
function transferMenuItems(context: LibraryMenuTarget): SelectionItem[] {
  if (context.kind === "note") {
    return [noteSelectionItem(context.target)];
  }
  if (context.kind === "folder") {
    return [folderSelectionItem(context.path)];
  }
  if (context.kind === "multi") {
    return [...context.items];
  }
  return [];
}

/**
 * 目录菜单动作分发：笔记上的编辑/删除交回笔记动作表；
 * 复制把菜单捕获的对象写入会话剪贴板，粘贴复制到右键文件夹/笔记所在目录/根目录；
 * 「复制相对路径」把库根相对路径按多行写入系统文本剪贴板；「在文件夹中显示」「打开工作区文件夹」
 * 调用只读入口，失败走现有 Toast 通道；单个文件夹与多选的「删除」把菜单打开时捕获的选择
 * 快照交给根层检查/确认后提交，不按菜单对象的数量生成标题或动作词。
 * 菜单打开后目标被外部删除或替换时，动作仍带打开菜单时捕获的目标，不会命中同 id 的另一份；
 * 笔记动作表会按本地成功写入映射解析目标，只读路径按捕获时路径交给后端复核。
 */
export async function runLibraryMenuAction(
  actionId: LibraryMenuActionId,
  context: LibraryMenuTarget,
  deps: LibraryMenuDeps,
): Promise<boolean> {
  if (actionId === "new-note" || actionId === "new-folder") {
    // 右键文件夹 → 该文件夹内；右键空白 → 根目录；其它对象不猜目标。
    if (context.kind !== "folder" && context.kind !== "blank") {
      return false;
    }
    if (context.kind === "blank" && context.filtered === true) {
      return false;
    }
    const dir = context.kind === "folder" ? context.path : "";
    if (actionId === "new-note") {
      if (deps.requestCreateNote === undefined) {
        return false;
      }
      deps.requestCreateNote(dir);
      return true;
    }
    if (deps.requestCreateFolder === undefined) {
      return false;
    }
    deps.requestCreateFolder(dir);
    return true;
  }
  if (actionId === "move-to" || actionId === "copy-to") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestTransfer === undefined) {
      return false;
    }
    deps.requestTransfer(actionId === "move-to" ? "move" : "copy", items);
    return true;
  }
  if (actionId === "rename") {
    if (context.kind !== "folder" || deps.requestFolderRename === undefined) {
      return false;
    }
    deps.requestFolderRename(context.path);
    return true;
  }
  if (actionId === "copy") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestCopy === undefined) {
      return false;
    }
    deps.requestCopy(items);
    return true;
  }
  if (actionId === "cut") {
    const items = transferMenuItems(context);
    if (items.length === 0 || deps.requestCut === undefined) {
      return false;
    }
    deps.requestCut(items);
    return true;
  }
  if (actionId === "paste") {
    if (deps.requestPaste === undefined) {
      return false;
    }
    let dest: string;
    if (context.kind === "folder") {
      dest = context.path;
    } else if (context.kind === "note") {
      dest = parentDirOf(context.target.path);
    } else if (context.kind === "blank" && context.filtered !== true) {
      dest = "";
    } else {
      return false;
    }
    deps.requestPaste(dest);
    return true;
  }
  if (actionId === "edit" || actionId === "delete") {
    if (context.kind === "note") {
      return deps.actions.run(actionId, { target: context.target });
    }
    if (actionId === "delete" && context.kind === "folder") {
      if (deps.requestDeleteSelection === undefined) {
        return false;
      }
      deps.requestDeleteSelection([{ kind: "folder", path: context.path }]);
      return true;
    }
    return false;
  }
  if (actionId === "delete-many") {
    if (context.kind !== "multi") {
      return false;
    }
    const operations = libraryOperationsFor(context.items);
    if (!operations.actions.some((action) => action.id === "delete")) {
      return false;
    }
    if (deps.requestDeleteSelection === undefined) {
      return false;
    }
    deps.requestDeleteSelection(context.items);
    return true;
  }
  if (actionId === "copy-relative-path") {
    const paths = libraryMenuPaths(context).filter((path) => path !== "");
    if (paths.length === 0) {
      return false;
    }
    try {
      await deps.writeClipboard(paths.join("\n"));
    } catch {
      deps.reportFailure("没能复制相对路径", {
        ok: false,
        code: 0,
        message: messageOf(undefined),
      });
    }
    return true;
  }
  if (actionId === "reveal") {
    if (context.kind !== "note" && context.kind !== "folder") {
      return false;
    }
    const path = context.kind === "note" ? context.target.path : context.path;
    const outcome = await deps.api.revealItem(path);
    if (!outcome.ok) {
      deps.reportFailure("没能在文件夹中显示", outcome);
    }
    return true;
  }
  if (actionId === "open-workspace-folder") {
    if (context.kind !== "blank") {
      return false;
    }
    const outcome = await deps.api.openWorkspaceFolder();
    if (!outcome.ok) {
      deps.reportFailure("没能打开工作区文件夹", outcome);
    }
    return true;
  }
  return false;
}
