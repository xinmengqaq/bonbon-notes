import type { IconName } from "../icons.ts";

/** 确认摘要的语义色调；只影响图标/提示/磁贴的强调色，全部来自 tokens。 */
export type ConfirmSummaryTone = "neutral" | "brand" | "info" | "ok" | "warn" | "danger";

export interface ConfirmSummaryIcon {
  readonly name: IconName;
  readonly tone?: ConfirmSummaryTone;
}

/** 数量磁贴里的一项：大数字 + 短标签 + 图标/色调，0 值由组件弱化。 */
export interface ConfirmSummaryStat {
  readonly value: number;
  readonly label: string;
  readonly icon?: IconName;
  readonly tone?: ConfirmSummaryTone;
}

/** 列表或结果徽标里的一项：图标只做装饰，语义由 text 承担。 */
export interface ConfirmSummaryListItem {
  readonly icon?: IconName;
  readonly text: string;
}

/** 流程节点（来源/目标）：图标瓦片 + 名称或路径面包屑 + 可选短副标题。 */
export interface ConfirmSummaryFlowNode {
  readonly icon: IconName;
  readonly tone?: ConfirmSummaryTone;
  /** 多对象来源时的附加图标，与主图标并排。 */
  readonly extraIcons?: readonly ConfirmSummaryIcon[];
  readonly title: string;
  readonly subtitle?: string;
  /** 目标路径的面包屑段；给出时优先于 title 渲染路径。 */
  readonly segments?: readonly string[];
}

/** 挂在目标卡上的结果徽标（如复制自动编号后的新名称）。 */
export interface ConfirmSummaryFlowResult {
  readonly label?: string;
  readonly items: readonly ConfirmSummaryListItem[];
}

/** 无数量时的空状态视觉（如空文件夹）。 */
export interface ConfirmSummaryEmpty {
  readonly icon?: IconName;
  readonly tone?: ConfirmSummaryTone;
  readonly label: string;
}

/**
 * 确认框结构化摘要的一段。纯展示模型，由调用方给出文案；
 * 可见界面优先用视觉表达（流程卡、磁贴、徽标），完整语义放进读屏文本。
 */
export type ConfirmSummarySection =
  | {
      readonly kind: "notice";
      readonly text: string;
      readonly tone?: "warn" | "info" | "danger";
      readonly icon?: IconName;
      /** 读屏/测试用的完整说明；缺省用 text。 */
      readonly readable?: string;
    }
  | {
      readonly kind: "flow";
      readonly from: ConfirmSummaryFlowNode;
      readonly to: ConfirmSummaryFlowNode;
      readonly result?: ConfirmSummaryFlowResult;
      /** 读屏用整句；给空串时不在读屏文本里追加目标行。 */
      readonly readable?: string;
    }
  | {
      readonly kind: "impact";
      /** 读屏前缀（如「此文件夹包含」）；可见界面不显示说明句。 */
      readonly label?: string;
      readonly stats: readonly ConfirmSummaryStat[];
      readonly empty?: ConfirmSummaryEmpty;
      /** 读屏/测试用的补充说明；不显示在界面上。 */
      readonly readable?: string;
      /** 兼容旧结构：无数量时的可见短句与读屏脚注（新调用方改用 empty/readable）。 */
      readonly text?: string;
      readonly icon?: IconName;
      readonly tone?: ConfirmSummaryTone;
      readonly footnote?: string;
    }
  | {
      readonly kind: "list";
      readonly label: string;
      readonly items: readonly ConfirmSummaryListItem[];
    };
