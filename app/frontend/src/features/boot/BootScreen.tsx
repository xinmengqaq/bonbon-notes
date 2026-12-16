import { BrandMark, Button } from "../../ui-kit/index.ts";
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
  switch (screen.status) {
    case "loading":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
        </main>
      );

    case "failed":
      return (
        <main className="app">
          <div className="wash" aria-hidden="true" />
          <div className="boot">
            <div className="boot__card">
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <p className="boot__error" role="alert">
                {screen.message}
              </p>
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
            <div className="boot__card">
              <BrandMark size={36} className="boot__brand" />
              <h1 className="boot__title">糖纸</h1>
              <p className="boot__line">选一个文件夹，你的笔记都存在那里。</p>
              {screen.message === null ? null : (
                <p className="boot__error" role="alert">
                  {screen.message}
                </p>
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
