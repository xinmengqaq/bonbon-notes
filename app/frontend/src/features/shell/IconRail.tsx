import type { ReactNode } from "react";
import { BrandMark, Icon } from "../../ui-kit/index.ts";
import "./shell.css";

export interface IconRailProps {
  /** 图标栏底部的通用槽位；Shell 不认识槽位里的业务。 */
  footer?: ReactNode;
}

/** 左侧 54px 图标栏：品牌、当前分区与底部槽位；设置齿轮等由调用方从 footer 注入。 */
export function IconRail({ footer }: IconRailProps) {
  const hasFooter = footer !== undefined && footer !== null;
  return (
    <div className="shell__rail">
      <BrandMark size={30} title="糖纸" className="shell__brand" />
      <span className="shell__section" title="目录" role="img" aria-label="当前分区：目录">
        <Icon name="library" size={16} />
      </span>
      {hasFooter ? <div className="shell__rail-footer">{footer}</div> : null}
    </div>
  );
}
