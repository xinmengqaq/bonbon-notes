import { useEffect, useState } from "react";
import { currentWindow, isMyGo } from "mygo-runtime";
import { Icon, IconButton } from "../../ui-kit/index.ts";
import "./window-controls.css";

export interface WindowControlsProps {
  className?: string;
}

/**
 * 自绘窗口控制按钮：仅在 mygo 窗口里渲染，浏览器预览不显示。
 * 关闭走 mygo 的窗口关闭事件，仍由后端 OnClose 做保存握手。
 */
export function WindowControls({ className }: WindowControlsProps) {
  const [native] = useState(() => isMyGo());
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    if (!native) {
      return;
    }
    let cancelled = false;
    let frame = 0;
    const sync = () => {
      void currentWindow.isMaximized().then(
        (next) => {
          if (!cancelled) {
            setMaximized(next);
          }
        },
        () => undefined,
      );
    };
    // 双击拖动区或贴靠改变最大化状态时没有按钮点击，靠窗口尺寸变化回读。
    const onResize = () => {
      if (frame !== 0) {
        return;
      }
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        sync();
      });
    };
    sync();
    window.addEventListener("resize", onResize);
    return () => {
      cancelled = true;
      window.removeEventListener("resize", onResize);
      if (frame !== 0) {
        window.cancelAnimationFrame(frame);
      }
    };
  }, [native]);

  if (!native) {
    return null;
  }

  const toggleMaximize = () => {
    void currentWindow.toggleMaximize().then(
      () => {
        void currentWindow.isMaximized().then(setMaximized, () => undefined);
      },
      () => undefined,
    );
  };

  return (
    <div
      className={className === undefined ? "window-controls" : `window-controls ${className}`}
      role="group"
      aria-label="窗口控制"
    >
      <IconButton
        className="window-controls__btn"
        label="最小化"
        onClick={() => void currentWindow.minimize().catch(() => undefined)}
      >
        <Icon name="minimize" size={14} strokeWidth={1.8} />
      </IconButton>
      <IconButton
        className="window-controls__btn"
        label={maximized ? "还原" : "最大化"}
        onClick={toggleMaximize}
      >
        <Icon name={maximized ? "restore" : "maximize"} size={13} strokeWidth={1.8} />
      </IconButton>
      <IconButton
        className="window-controls__btn window-controls__btn--close"
        label="关闭"
        onClick={() => void currentWindow.close().catch(() => undefined)}
      >
        <Icon name="close" size={14} strokeWidth={1.9} />
      </IconButton>
    </div>
  );
}
