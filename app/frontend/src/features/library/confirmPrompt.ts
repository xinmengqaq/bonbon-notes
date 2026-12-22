/*
 * 确认框的视觉结构拼装与读屏纯文本：移动/复制与删除确认共用。
 * 纯逻辑，不读 DOM、不调后端；可见排版由 ui-kit 的 ConfirmSummary 负责。
 */
import type {
  ConfirmSummarySection,
  ConfirmSummaryStat,
} from "../../ui-kit/index.ts";
import { ROOT_LOCATION_LABEL } from "./tree.ts";

export const TRANSFER_CHANGED_NOTICE =
  "确认时有内容发生了变化，请核对下面的最新内容后再确认。";
export const DELETE_CHANGED_NOTICE =
  "确认时有内容发生了变化，请核对下面的最新范围后再确认。";
/** 可见警示条的短句；完整说明留在 readable 里给读屏。 */
export const SHORT_CHANGED_NOTICE = "内容已变化，请核对后确认";

export function noteStat(value: number): ConfirmSummaryStat {
  return { value, label: "篇笔记", icon: "note", tone: "info" };
}

export function otherFilesStat(value: number): ConfirmSummaryStat {
  return { value, label: "个其他文件", icon: "file", tone: "neutral" };
}

export function subfoldersStat(value: number): ConfirmSummaryStat {
  return { value, label: "个子文件夹", icon: "folder", tone: "brand" };
}

export function folderImpactStats(
  notes: number,
  otherFiles: number,
  subfolders: number,
): ConfirmSummaryStat[] {
  return [noteStat(notes), otherFilesStat(otherFiles), subfoldersStat(subfolders)];
}

/** 目标路径的面包屑段；工作区根目录返回单个根名称段。 */
export function pathSegmentsOf(path: string): string[] {
  const segments = path.split("/").filter((segment) => segment !== "");
  return segments.length === 0 ? [ROOT_LOCATION_LABEL] : segments;
}

function statText(stat: ConfirmSummaryStat): string {
  return `${stat.value} ${stat.label}`;
}

/** 把结构化摘要拼成读屏/测试用的纯文本，与可见内容同源，避免两套文案。 */
export function confirmSummaryText(sections: readonly ConfirmSummarySection[]): string {
  const lines: string[] = [];
  for (const section of sections) {
    switch (section.kind) {
      case "notice":
        lines.push(section.readable ?? section.text);
        break;
      case "flow": {
        if (section.readable !== undefined) {
          if (section.readable !== "") {
            lines.push(section.readable);
          }
        } else {
          const target =
            section.to.segments !== undefined && section.to.segments.length > 0
              ? section.to.segments.join(" / ")
              : section.to.title;
          lines.push(`目标位置：${target}`);
        }
        if (section.result !== undefined && section.result.items.length > 0) {
          lines.push(
            `${section.result.label ?? "新名称"}：${section.result.items
              .map((item) => item.text)
              .join("、")}`,
          );
        }
        break;
      }
      case "impact": {
        if (section.stats.length > 0) {
          const stats = section.stats.map(statText).join("、");
          if (section.label !== undefined) {
            lines.push(`${section.label}：${stats}`);
          } else if (section.stats.length === 1) {
            lines.push(`共 ${stats}`);
          } else {
            lines.push(stats);
          }
        } else if (section.text !== undefined) {
          lines.push(section.text);
        } else if (section.empty !== undefined && section.readable === undefined) {
          lines.push(section.empty.label);
        }
        if (section.footnote !== undefined) {
          lines.push(section.footnote);
        }
        if (section.readable !== undefined) {
          lines.push(section.readable);
        }
        break;
      }
      case "list":
        lines.push(`${section.label}：${section.items.map((item) => item.text).join("、")}`);
        break;
    }
  }
  return lines.join("\n");
}
