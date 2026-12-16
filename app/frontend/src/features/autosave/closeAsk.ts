import type { AutosaveStore, CloseChoice } from "./store.ts";

declare global {
  interface Window {
    /**
     * 后端 OnClose 在 __flush() 失败后调用：页面画确认框，用户选完才 resolve。
     * 删掉它，关窗失败时后端只能留窗，用户看不到任何可以点的东西。
     */
    __closeAsk?: () => Promise<CloseChoice>;
  }
}

/** 把关窗确认框的入口挂到 window 上；返回卸载时的清理函数。 */
export function installCloseAsk(store: AutosaveStore): () => void {
  window.__closeAsk = () => store.askClose();
  return () => {
    delete window.__closeAsk;
  };
}
