import { useLayoutEffect, useRef } from "react";
import { BrandMark, Button, InlineNotice, animateBootCard } from "../../ui-kit/index.ts";
import type { BootView } from "./store.ts";
import "./boot.css";

export interface BootScreenProps {
  /** 启动状态机当前停在哪一步；ready 由 app 换成 Shell。 */
  screen: BootView;
  onPick: () => void;
  onRetry: () => void;
}

/** 首启、启动中、启动失败三个整屏状态；只负责画，选夹与重试交给调用方。 */
export function BootScreen({ screen, onPick, onRetry }: BootScreenProps) {
  const card = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    if (screen.status !== "loading" && card.current !== null) {
      animateBootCard(card.current);
    }
  }, [screen.status]);

  switch (screen.status) {
    case "loading":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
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

    case "picking":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          <div className="boot">
            <div className="boot__card" ref={card}>
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <p className="boot__line">选一个文件夹，你的笔记都存在那里。</p>
              {screen.message === null ? null : (
                <InlineNotice tone="danger" animate className="boot__notice">
                  {screen.message}
                </InlineNotice>
              )}
              <Button variant="primary" onClick={onPick}>
                选个位置
              </Button>
            </div>
          </div>
        </main>
      );

    case "ready":
      return null;
  }
}
