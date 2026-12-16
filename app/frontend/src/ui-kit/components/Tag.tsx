import type { ReactNode } from "react";
import "./tag.css";

export interface TagProps {
  children: ReactNode;
  /** 标签被截断时，悬停能看到全文。 */
  title?: string;
}

/** 只读的标签气泡。标签筛选是 tag-filter 的事，这里不接收点击。 */
export function Tag({ children, title }: TagProps) {
  return (
    <span className="tag" title={title}>
      {children}
    </span>
  );
}
