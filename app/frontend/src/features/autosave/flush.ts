import type { AutosaveStore } from "./store.ts";

declare global {
  interface Window {
    /**
     * 后端 OnClose 在关窗前调用：true 才关窗，false 或 2 秒没回应按保存失败处理。
     * 删掉它，正常关窗会永远被当成没存完。
     */
    __flush?: () => Promise<boolean>;
  }
}

/** 把页面的作答挂到 window 上；返回卸载时的清理函数。 */
export function installFlush(store: AutosaveStore): () => void {
  window.__flush = () => store.flush();
  return () => {
    delete window.__flush;
  };
}
