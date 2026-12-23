import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { BrandMark, Button, InlineNotice, animateBootCard } from "../../ui-kit/index.ts";
import { PendingRecoveryPanel } from "./PendingRecoveryPanel.tsx";
import type { BootView } from "./store.ts";
import "./boot.css";

export interface BootScreenProps {
  /** 启动状态机当前停在哪一步；ready 由 app 换成 Shell。 */
  screen: BootView;
  projects: ReactNode;
  onRetry: () => void;
  /** 重试某一个待恢复库根；只由 picking 画面的待恢复面板触发。 */
  onRetryPending: (path: string) => void;
  /** 窗口按钮槽位；由根层注入，启动页不认识外壳实现。 */
  windowControls?: ReactNode;
}

/** 首启、启动中、启动失败三个整屏状态；只负责画，项目选择与重试交给调用方。 */
export function BootScreen({ screen, projects, onRetry, onRetryPending, windowControls }: BootScreenProps) {
  const card = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (screen.status !== "loading" && card.current !== null) {
      animateBootCard(card.current);
    }
  }, [screen.status]);

  const chrome = (
    <>
      <div className="boot__drag" aria-hidden="true" />
      {windowControls}
    </>
  );

  switch (screen.status) {
    case "loading":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          {chrome}
          <div className="boot">
            <div
              className="boot__card boot__card--loading"
              role="status"
              aria-label="正在启动"
            >
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <span className="boot__progress" aria-hidden="true">
                <i className="motion-indeterminate" />
              </span>
            </div>
          </div>
        </main>
      );

    case "failed":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          {chrome}
          <div className="boot">
            <div className="boot__card" ref={card}>
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <InlineNotice tone="danger" className="boot__notice">
                {screen.message}
              </InlineNotice>
              <Button variant="primary" onClick={onRetry}>
                重试
              </Button>
            </div>
          </div>
        </main>
      );

    case "picking": {
      const showRecovery = screen.pendingKnown && screen.pending.length > 0;
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          {chrome}
          <div className="boot">
            <div className="boot__card" ref={card}>
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <p className="boot__line">选择项目</p>
              {projects}
              {showRecovery ? (
                <PendingRecoveryPanel
                  pending={screen.pending}
                  pendingKnown={screen.pendingKnown}
                  retrying={screen.retrying}
                  onRetry={onRetryPending}
                  className="boot__recovery"
                />
              ) : null}
            </div>
          </div>
        </main>
      );
    }

    case "ready":
      return null;
  }
}
