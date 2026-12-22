/*
 * 移动、复制与目录选择的纯逻辑：预检阻止信息、确认文案、完成提示与选中对象的请求目标。
 * 不读 DOM、不调后端；根层 app-actions 负责编排，目录组件只消费结果。
 */
import type { TransferPrecheckProblems } from "../../shared/errors.ts";
import type {
  ItemTarget,
  NoteTarget,
  PrecheckItem,
  PrecheckItemsData,
} from "../../shared/types.ts";
import type { ConfirmSummaryFlowNode, ConfirmSummarySection } from "../../ui-kit/index.ts";
import {
  confirmSummaryText,
  folderImpactStats,
  noteStat,
  pathSegmentsOf,
  SHORT_CHANGED_NOTICE,
  TRANSFER_CHANGED_NOTICE,
} from "./confirmPrompt.ts";
import { mergeSelection } from "./operations.ts";
import type { MergedSelection } from "./operations.ts";
import type { SelectionItem } from "./selection.ts";
import { folderPathLabel, parentDirOf } from "./tree.ts";

export type TransferOp = "move" | "copy";

export interface TransferPromptInput {
  readonly op: TransferOp;
  readonly dest: string;
  readonly precheck: PrecheckItemsData;
  /** 确认后因 2004 重新预检时提示内容已变化。 */
  readonly changed: boolean;
}

export interface TransferPrompt {
  readonly title: string;
  /** 读屏与测试用的纯文本摘要，由 details 同源生成。 */
  readonly description: string;
  /** ConfirmSummary 的视觉结构：对象→目标流程、结果徽标、影响磁贴、无需移动列表与变化提示。 */
  readonly details: readonly ConfirmSummarySection[];
  readonly confirmLabel: string;
}

function baseNameOf(path: string): string {
  const segments = path.split("/").filter((segment) => segment !== "");
  return segments.at(-1) ?? "";
}

function noteLabelOf(path: string): string {
  const name = baseNameOf(path);
  return name.toLowerCase().endsWith(".md") ? name.slice(0, -3) : name;
}

function verbOf(op: TransferOp): string {
  return op === "move" ? "移动" : "复制";
}

/** 来源视觉节点：单个对象显示图标+名称+父目录；多选用图标组合+数量。 */
function sourceNodeOf(
  items: readonly PrecheckItem[],
  folders: readonly PrecheckItem[],
  notes: readonly PrecheckItem[],
): ConfirmSummaryFlowNode {
  if (items.length === 1) {
    const item = items[0]!;
    if (item.kind === "folder") {
      return {
        icon: "folder",
        tone: "brand",
        title: baseNameOf(item.path),
        subtitle: folderPathLabel(parentDirOf(item.path)),
      };
    }
    return {
      icon: "note",
      tone: "info",
      title: noteLabelOf(item.path),
      subtitle: folderPathLabel(parentDirOf(item.path)),
    };
  }
  if (folders.length > 0 && notes.length > 0) {
    return {
      icon: "folder",
      tone: "brand",
      extraIcons: [{ name: "note", tone: "info" }],
      title: `${items.length} 项`,
    };
  }
  if (folders.length > 0) {
    return { icon: "folder", tone: "brand", title: `${folders.length} 个文件夹` };
  }
  return { icon: "note", tone: "info", title: `${notes.length} 篇笔记` };
}

/** 预检返回的阻止问题：冲突路径、夹内无法重定位引用的笔记与外部引用方。 */
export function precheckProblemsOf(precheck: PrecheckItemsData): TransferPrecheckProblems {
  const unresolved: string[] = [];
  for (const item of precheck.items) {
    if (item.unresolved !== undefined) {
      unresolved.push(...item.unresolved);
    }
  }
  return {
    conflicts: precheck.conflicts ?? [],
    unresolved,
    referencedBy: precheck.referencedBy ?? [],
  };
}

/**
 * 移动/复制确认内容：标题点明动作与对象，视觉主体表达「什么 → 到哪里」、自动编号新名称、
 * 影响范围磁贴、无需移动项与 2004 变化提示；完整语义放进同源 description 给读屏。
 */
export function transferPromptOf(input: TransferPromptInput): TransferPrompt {
  const { op, dest, precheck, changed } = input;
  const verb = verbOf(op);
  const items = precheck.items;
  let title: string;
  if (items.length === 1) {
    const item = items[0]!;
    title =
      item.kind === "folder"
        ? `${verb}「${folderPathLabel(item.path)}」？`
        : `${verb}《${noteLabelOf(item.path)}》？`;
  } else {
    title = `${verb}选中的 ${items.length} 项？`;
  }

  const folders = items.filter((item) => item.kind === "folder");
  const notes = items.filter((item) => item.kind === "note");
  const renamed =
    op === "copy"
      ? items.filter((item) => baseNameOf(item.target) !== baseNameOf(item.path))
      : [];
  const result =
    renamed.length > 0
      ? {
          label: "新名称",
          items: renamed.map((item) => ({
            icon: item.kind === "folder" ? ("folder" as const) : ("note" as const),
            text: baseNameOf(item.target),
          })),
        }
      : undefined;

  const details: ConfirmSummarySection[] = [];
  if (changed) {
    details.push({
      kind: "notice",
      text: SHORT_CHANGED_NOTICE,
      tone: "warn",
      readable: TRANSFER_CHANGED_NOTICE,
    });
  }
  details.push({
    kind: "flow",
    from: sourceNodeOf(items, folders, notes),
    to: {
      icon: "folder",
      tone: "brand",
      title: folderPathLabel(dest),
      segments: pathSegmentsOf(dest),
    },
    ...(result === undefined ? {} : { result }),
  });

  if (folders.length > 0) {
    const folderNotes = folders.reduce((sum, item) => sum + item.notes, 0);
    const otherFiles = folders.reduce((sum, item) => sum + (item.otherFiles ?? 0), 0);
    const subfolders = folders.reduce((sum, item) => sum + (item.subfolders ?? 0), 0);
    const totalNotes = folderNotes + notes.length;
    const folderFootnote =
      op === "move" ? "文件夹会连同内部内容一起移动。" : "文件夹会连同内部内容一起复制。";
    const singleEmpty =
      folders.length === 1 &&
      notes.length === 0 &&
      folderNotes === 0 &&
      otherFiles === 0 &&
      subfolders === 0;
    if (singleEmpty) {
      details.push({
        kind: "impact",
        stats: [],
        empty: { icon: "folder", tone: "brand", label: "空文件夹" },
        readable: `这是一个空文件夹。${folderFootnote}`,
      });
    } else if (folders.length === 1 && notes.length === 0) {
      details.push({
        kind: "impact",
        label: "此文件夹包含",
        stats: folderImpactStats(folderNotes, otherFiles, subfolders),
        readable: folderFootnote,
      });
    } else if (notes.length === 0 && totalNotes === 0 && otherFiles === 0 && subfolders === 0) {
      details.push({
        kind: "impact",
        stats: [],
        empty: { icon: "folder", tone: "brand", label: "空文件夹" },
        readable: `这些文件夹都是空的。${folderFootnote}`,
      });
    } else if (notes.length === 0) {
      details.push({
        kind: "impact",
        label: "这些文件夹共包含",
        stats: folderImpactStats(totalNotes, otherFiles, subfolders),
        readable: folderFootnote,
      });
    } else {
      details.push({
        kind: "impact",
        label: "共包含",
        stats: folderImpactStats(totalNotes, otherFiles, subfolders),
        readable: folderFootnote,
      });
    }
  } else if (notes.length > 1) {
    details.push({ kind: "impact", stats: [noteStat(notes.length)] });
  }

  if (op === "move") {
    const noop = items.filter((item) => item.noop === true);
    if (noop.length > 0) {
      details.push({
        kind: "list",
        label: "已在目标位置，不会移动",
        items: noop.map((item) => ({
          icon: item.kind === "folder" ? "folder" : "note",
          text: item.path,
        })),
      });
    }
  }

  return {
    title,
    description: confirmSummaryText(details),
    details,
    confirmLabel: verb,
  };
}

/** 操作完成的一次性结果提醒；不夸大也不带常驻说明。 */
export function transferDoneMessage(op: TransferOp, count: number, dest: string): string {
  const label = folderPathLabel(dest);
  if (count <= 1) {
    return op === "move" ? `已移动到「${label}」` : `已复制到「${label}」`;
  }
  return op === "move"
    ? `已移动 ${count} 项到「${label}」`
    : `已复制 ${count} 项到「${label}」`;
}

/** 预检发现全部对象已在目标位置（移动无需写盘）时的提示。 */
export function alreadyAtDestinationMessage(dest: string): string {
  return `选中的对象已经在「${folderPathLabel(dest)}」`;
}

/** 提交失败的标题：单个对象点名，多选用「选中的对象」。 */
export function transferFailureTitle(
  op: TransferOp,
  items: readonly Pick<PrecheckItem, "kind" | "path">[],
): string {
  const verb = verbOf(op);
  if (items.length === 1) {
    const item = items[0]!;
    return item.kind === "folder"
      ? `没能${verb}「${folderPathLabel(item.path)}」`
      : `没能${verb}《${noteLabelOf(item.path)}》`;
  }
  return `没能${verb}选中的对象`;
}

export interface TransferTargets {
  readonly merged: MergedSelection;
  readonly targets: ItemTarget[];
  /** 快照里已不在副本中的笔记；调用方按 1001 停下。 */
  readonly missing: SelectionItem | null;
}

/** 把选中快照归并后转成预检目标：文件夹只带路径，夹外笔记带最新副本版本证据。 */
export function transferTargetsOf(
  items: readonly SelectionItem[],
  resolveNote: (item: SelectionItem & { kind: "note" }) => NoteTarget | null,
): TransferTargets {
  const merged = mergeSelection(items);
  const targets: ItemTarget[] = [];
  let missing: SelectionItem | null = null;
  for (const folder of merged.folders) {
    targets.push({ kind: "folder", path: folder });
  }
  for (const item of merged.notes) {
    const target = resolveNote(item);
    if (target === null) {
      missing = item;
      continue;
    }
    targets.push({ id: target.id, path: target.path, baseMtime: target.baseMtime });
  }
  return { merged, targets, missing };
}
