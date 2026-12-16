import type { ReactNode } from "react";
import { BrandMark, Icon } from "../../ui-kit/index.ts";
import "./shell.css";

export interface ShellProps {
  sidebar: ReactNode;
  main: ReactNode;
  /** 顶部栏。模块还没到，不传时这一行整行收起，主区向上占满。 */
  topbar?: ReactNode;
  /** 图标栏底部的通用槽位；Shell 不认识槽位里的业务。 */
  railFooter?: ReactNode;
}

/** 窗口骨架：54px 图标栏 + 306px 侧栏 + 主区。只收槽位，不认识任何功能模块。 */
export function Shell({ sidebar, main, topbar, railFooter }: ShellProps) {
  const hasTopbar = topbar !== undefined && topbar !== null;
  const hasRailFooter = railFooter !== undefined && railFooter !== null;
  const classes = ["shell", hasTopbar ? "shell--topbar" : ""].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <div className="wash" aria-hidden="true" />

      <div className="shell__rail">
        <BrandMark size={30} title="糖纸" className="shell__brand" />
        <span className="shell__section" title="目录" aria-hidden="true">
          <Icon name="library" size={16} />
        </span>
        {hasRailFooter ? <div className="shell__rail-footer">{railFooter}</div> : null}
      </div>

      <aside className="shell__sidebar">{sidebar}</aside>

      {hasTopbar ? <header className="shell__topbar">{topbar}</header> : null}

      <main className="shell__main">{main}</main>
    </div>
  );
}
