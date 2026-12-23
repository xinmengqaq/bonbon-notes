import type { ReactNode } from "react";
import { IconRail } from "./IconRail.tsx";
import { WindowControls } from "./WindowControls.tsx";
import "./shell.css";

export interface ShellProps {
  inert?: boolean;
  railSections: ReactNode;
  sidebar: ReactNode;
  main: ReactNode;
  /** 顶部栏。没有打开的页签时留空，顶栏行仍作为窗口拖动区并承载窗口按钮。 */
  topbar?: ReactNode;
  /** 图标栏底部的通用槽位；Shell 不认识槽位里的业务。 */
  railFooter?: ReactNode;
}

/** 窗口骨架：54px 图标栏 + 306px 侧栏 + 主区。只收槽位，不认识任何功能模块。 */
export function Shell({ inert, sidebar, main, topbar, railFooter, railSections }: ShellProps) {
  const hasTopbar = topbar !== undefined && topbar !== null;
  return (
    <div className="shell shell--topbar" inert={inert}>
      <div className="wash" aria-hidden="true" />
      <IconRail sections={railSections} footer={railFooter} />
      <aside className="shell__sidebar">{sidebar}</aside>
      <header className={hasTopbar ? "shell__topbar" : "shell__topbar shell__topbar--empty"}>
        {topbar}
        <WindowControls />
      </header>
      <main className="shell__main">{main}</main>
    </div>
  );
}
