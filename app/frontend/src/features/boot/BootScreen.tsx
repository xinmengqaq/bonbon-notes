import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import { BrandMark, Button, InlineNotice, animateBootCard } from "../../ui-kit/index.ts";
import { messageOf } from "../../shared/errors.ts";
import { PendingRecoveryPanel } from "./PendingRecoveryPanel.tsx";
import type { BootView } from "./store.ts";
import "./boot.css";

export interface BootScreenProps {
  /** 启动状态机当前停在哪一步；ready 由 app 换成 Shell。 */
  screen: BootView;
  onPick: () => void;
  onRetry: () => void;
  /** 重试某一个待恢复库根；只由 picking 画面的待恢复面板触发。 */
  onRetryPending: (path: string) => void;
  /** 窗口按钮槽位；由根层注入，启动页不认识外壳实现。 */
  windowControls?: ReactNode;
}

/** 首启、启动中、启动失败三个整屏状态；只负责画，选夹与重试交给调用方。 */
export function BootScreen({ screen, onPick, onRetry, onRetryPending, windowControls }: BootScreenProps) {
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
      const showRecovery =
        (screen.pendingKnown && screen.pending.length > 0) || screen.refreshError !== null;
      // 列表未知且面板已承接 2008 提示时，卡片顶部不再重复同一句提示。
      const skipDuplicateNotice =
        !screen.pendingKnown && showRecovery && screen.message === messageOf(2008);
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          {chrome}
          <div className="boot">
            <div className="boot__card" ref={card}>
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <p className="boot__line">选一个文件夹，你的笔记都存在那里。</p>
              {screen.message === null || skipDuplicateNotice ? null : (
                <InlineNotice tone="danger" animate className="boot__notice">
                  {screen.message}
                </InlineNotice>
              )}
              {showRecovery ? (
                <PendingRecoveryPanel
                  pending={screen.pending}
                  pendingKnown={screen.pendingKnown}
                  retrying={screen.retrying}
                  errors={screen.errors}
                  refreshError={screen.refreshError}
                  onRetry={onRetryPending}
                  className="boot__recovery"
                />
              ) : null}
              <Button variant="primary" onClick={onPick}>
                选个位置
              </Button>
            </div>
          </div>
        </main>
      );
    }

    case "ready":
      return null;
  }
}
