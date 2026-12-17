import type { SavePhase } from "../../shared/types.ts";

/** 手动保存按钮的外观/文案状态；纯逻辑，store 与组件都只照这个结果画。 */
export interface SaveButtonState {
  disabled: boolean;
  /** aria-label 与简化称呼。 */
  label: string;
  /** 悬停/聚焦说明；写清当前状态或按钮会做什么。 */
  hint: string;
}

/**
 * 页签栏右侧的保存入口状态：
 * 没有当前篇禁用；已保存仍可点但明确告知状态；保存中给进行中反馈；失败提示点此重试。
 */
export function saveButtonState(phase: SavePhase | null): SaveButtonState {
  if (phase === null) {
    return { disabled: true, label: "保存", hint: "没有打开的笔记" };
  }
  switch (phase) {
    case "saved":
      return { disabled: false, label: "保存", hint: "已保存" };
    case "dirty":
      return { disabled: false, label: "保存", hint: "保存当前笔记（Ctrl+S）" };
    case "saving":
      return { disabled: false, label: "保存中", hint: "正在保存…" };
    case "failed":
      return { disabled: false, label: "重试保存", hint: "保存失败，点此重试" };
  }
}
