/*
 * 目录选择的可用操作与删除确认文案：从选中对象推导当前批次真正可执行的批量操作，
 * 并把父子同时选中的对象归并为最上层对象。纯逻辑，不读 DOM、不调后端；
 * 多选右键菜单、目录快捷键与删除确认框共用同一份判断。
 * 混合选择只提供所有选中对象都支持的操作；多选都支持删除，仅笔记多选还支持复制。
 * 菜单与动作文字只用 Windows 习惯的动作词，不生成选中标题或带数量的标签。
 */
import type { ConfirmSummarySection } from "../../ui-kit/index.ts";
import { confirmSummaryText, DELETE_CHANGED_NOTICE, folderImpactStats } from "./confirmPrompt.ts";
import { folderPathLabel, parentDirOf } from "./tree.ts";
import { isPathInsideFolder, selectionKey } from "./selection.ts";
import type { SelectionItem } from "./selection.ts";


/** 新建笔记/文件夹的目标目录推导：resolved 表示有确定目录（"" 为根目录），choose 表示必须由用户明确选择。 */
export type CreateLocation =
  | { readonly kind: "resolved"; readonly dir: string }
  | { readonly kind: "choose" };

/**
 * 按设计 §3.4 从当前选中推导新建位置：
 * 未选中 → 根目录；单个文件夹 → 其内部；单篇笔记 → 所在目录；
 * 同目录多选笔记 → 该目录；跨目录、含文件夹的多选或混合选择 → 必须明确选择位置，不猜。
 */
export function createLocationFor(items: readonly SelectionItem[]): CreateLocation {
  if (items.length === 0) {
    return { kind: "resolved", dir: "" };
  }
  if (items.length === 1) {
    const item = items[0]!;
    if (item.kind === "folder") {
      return { kind: "resolved", dir: item.path };
    }
    return { kind: "resolved", dir: parentDirOf(item.path) };
  }
  let dir: string | null = null;
  for (const item of items) {
    if (item.kind !== "note") {
      return { kind: "choose" };
    }
    const parent = parentDirOf(item.path);
    if (dir === null) {
      dir = parent;
    } else if (dir !== parent) {
      return { kind: "choose" };
    }
  }
  return { kind: "resolved", dir: dir ?? "" };
}

export type LibraryBatchActionId = "duplicate" | "delete";

export interface LibraryBatchAction {
  readonly id: LibraryBatchActionId;
  readonly label: string;
}

export interface LibraryOperations {
  readonly folders: number;
  readonly notes: number;
  /** 当前选中集合可用的批量操作；空选择与单选没有批量操作，多选都支持删除。 */
  readonly actions: readonly LibraryBatchAction[];
}

export function libraryOperationsFor(items: readonly SelectionItem[]): LibraryOperations {
  let folders = 0;
  for (const item of items) {
    if (item.kind === "folder") {
      folders += 1;
    }
  }
  const notes = items.length - folders;
  const actions: LibraryBatchAction[] = [];
  if (items.length > 1 && folders === 0 && notes > 1) {
    actions.push({ id: "duplicate", label: "复制" });
  }
  if (items.length > 1) {
    actions.push({ id: "delete", label: "删除" });
  }
  return { folders, notes, actions };
}

/** 父子同时选中时归并后的顶层对象：只留最上层文件夹与夹外笔记，兄弟文件夹各自保留。 */
export interface MergedSelection {
  readonly folders: readonly string[];
  readonly notes: readonly (SelectionItem & { readonly kind: "note" })[];
}

export type MergedDeleteSelection = MergedSelection;

/**
 * 按设计 §6.3 归并选择：父文件夹已选中时，其内部被选中的子文件夹和笔记不再单独处理；
 * 路径包含按目录段判断（`工作` 与 `工作备份` 不是父子），同一笔记只留一次。
 */
export function mergeSelection(items: readonly SelectionItem[]): MergedSelection {
  const selectedFolders: string[] = [];
  for (const item of items) {
    if (item.kind === "folder" && item.path !== "" && !selectedFolders.includes(item.path)) {
      selectedFolders.push(item.path);
    }
  }
  const folders = selectedFolders.filter(
    (path) => !selectedFolders.some((other) => other !== path && isPathInsideFolder(other, path)),
  );
  const notes: (SelectionItem & { readonly kind: "note" })[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item.kind !== "note") {
      continue;
    }
    if (folders.some((folder) => isPathInsideFolder(folder, item.path))) {
      continue;
    }
    const key = selectionKey(item);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    notes.push(item);
  }
  return { folders, notes };
}

/** 删除确认沿用同一份父子归并结果；保留旧导出名供既有调用方与测试使用。 */
export function mergeDeleteSelection(items: readonly SelectionItem[]): MergedDeleteSelection {
  return mergeSelection(items);
}

/** 写进删除确认框的文件夹影响范围：递归三类数量；指纹留在提交目标里，不进文案。 */
export interface DeletePromptFolder {
  readonly path: string;
  readonly notes: number;
  readonly otherFiles: number;
  readonly subfolders: number;
}

export interface DeletePromptInput {
  readonly folders: readonly DeletePromptFolder[];
  /** 夹外被选中并要删除的笔记数；夹内笔记已计入所属文件夹，不重复计。 */
  readonly notes: number;
  /** 2004 重新取数后再次确认：明确告诉用户内容已变化。 */
  readonly changed: boolean;
}

export interface DeletePrompt {
  readonly title: string;
  /** 读屏与测试用的纯文本摘要，由 details 同源生成。 */
  readonly description: string;
  /** ConfirmSummary 的结构化内容：影响范围分组与移入回收站说明。 */
  readonly details: readonly ConfirmSummarySection[];
  readonly confirmLabel: string;
}

const DELETE_FOOTNOTE = "所有内容都将移入系统回收站，还能还原。";
const DELETE_EMPTY_FOOTNOTE = "会移入系统回收站，还能还原。";

function emptyFolderImpact(text: string): ConfirmSummarySection {
  return {
    kind: "impact",
    stats: [],
    text,
    icon: "folder",
    tone: "brand",
    footnote: DELETE_EMPTY_FOOTNOTE,
  };
}

/**
 * 删除文件夹/混合选择的确认文案（§9.2 与 §6.3）：
 * 明确对象、三类递归数量与移入系统回收站；空文件夹与只含子目录不伪造内容，混合选择只给聚合数量。
 */
export function deletePromptOf(input: DeletePromptInput): DeletePrompt {
  const folders = input.folders;
  const looseNotes = input.notes;
  const folderNotes = folders.reduce((sum, folder) => sum + folder.notes, 0);
  const otherFiles = folders.reduce((sum, folder) => sum + folder.otherFiles, 0);
  const subfolders = folders.reduce((sum, folder) => sum + folder.subfolders, 0);
  const notes = folderNotes + looseNotes;
  const details: ConfirmSummarySection[] = [];
  if (input.changed) {
    details.push({ kind: "notice", text: DELETE_CHANGED_NOTICE, tone: "warn" });
  }
  const confirmLabel = "移入回收站";
  if (folders.length === 1 && looseNotes === 0) {
    const folder = folders[0]!;
    if (notes === 0 && otherFiles === 0 && subfolders === 0) {
      details.push(emptyFolderImpact("这是一个空文件夹。"));
    } else {
      details.push({
        kind: "impact",
        label: "此文件夹包含",
        stats: folderImpactStats(notes, otherFiles, subfolders),
        footnote: DELETE_FOOTNOTE,
      });
    }
    return {
      title: `删除「${folderPathLabel(folder.path)}」？`,
      description: confirmSummaryText(details),
      details,
      confirmLabel,
    };
  }
  if (folders.length > 0 && looseNotes === 0) {
    if (notes === 0 && otherFiles === 0 && subfolders === 0) {
      details.push(emptyFolderImpact("这些文件夹都是空的。"));
    } else {
      details.push({
        kind: "impact",
        label: "这些文件夹共包含",
        stats: folderImpactStats(notes, otherFiles, subfolders),
        footnote: DELETE_FOOTNOTE,
      });
    }
    return {
      title: `删除选中的 ${folders.length} 个文件夹？`,
      description: confirmSummaryText(details),
      details,
      confirmLabel,
    };
  }
  details.push({
    kind: "impact",
    label: "共包含",
    stats: folderImpactStats(notes, otherFiles, subfolders),
    footnote: DELETE_FOOTNOTE,
  });
  return {
    title: "删除选中的文件夹和笔记？",
    description: confirmSummaryText(details),
    details,
    confirmLabel,
  };
}
