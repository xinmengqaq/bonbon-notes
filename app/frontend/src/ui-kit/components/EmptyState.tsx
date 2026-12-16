import type { ReactNode } from "react";
import { Icon } from "../icons.ts";
import type { IconName } from "../icons.ts";
import "./empty-state.css";

export interface EmptyStateProps {
  icon?: IconName;
  /** 一句话说清现在没有什么。 */
  title: string;
  /** 用户能做什么；失败时放后端给的提示文字。 */
  hint?: string;
  action?: ReactNode;
}

/** 空库、无结果、失败共用的一块居中提示。 */
export function EmptyState({ icon, title, hint, action }: EmptyStateProps) {
  return (
    <div className="empty">
      {icon === undefined ? null : (
        <span className="empty__icon">
          <Icon name={icon} size={22} />
        </span>
      )}
      <p className="empty__title">{title}</p>
      {hint === undefined ? null : <p className="empty__hint">{hint}</p>}
      {action === undefined ? null : <div className="empty__action">{action}</div>}
    </div>
  );
}
