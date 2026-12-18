import type { ReactNode } from "react";
import { IconRail } from "./IconRail.tsx";
import "./shell.css";

export interface ShellProps {
  railSections: ReactNode;
  sidebar: ReactNode;
  main: ReactNode;
  /** 顶部栏。没有打开的页签时不传，主区向上占满。 */
  topbar?: ReactNode;
  /** 图标栏底部的通用槽位；Shell 不认识槽位里的业务。 */
  railFooter?: ReactNode;
}

/** 窗口骨架：54px 图标栏 + 306px 侧栏 + 主区。只收槽位，不认识任何功能模块。 */
export function Shell({ sidebar, main, topbar, railFooter, railSections }: ShellProps) {
  const hasTopbar = topbar !== undefined && topbar !== null;
  const classes = ["shell", hasTopbar ? "shell--topbar" : ""].filter(Boolean).join(" ");
  return (
    <div className={classes}>
      <div className="wash" aria-hidden="true" />
      <IconRail sections={railSections} footer={railFooter} />
      <aside className="shell__sidebar">{sidebar}</aside>
      {hasTopbar ? <header className="shell__topbar">{topbar}</header> : null}
      <main className="shell__main">{main}</main>
    </div>
  );
}
