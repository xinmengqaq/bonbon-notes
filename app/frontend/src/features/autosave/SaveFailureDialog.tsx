import { useSyncExternalStore } from "react";
import { ConfirmDialog } from "../../ui-kit/index.ts";
import type { AutosaveStore } from "./store.ts";
import "./autosave.css";

/** 自动重试用完后的确认框；重试立刻再存，取消只收起对话框。 */
export function SaveFailureDialog({ store }: { store: AutosaveStore }) {
  const failure = useSyncExternalStore(store.subscribe, store.failure, store.failure);
  // 重试后后端还在 flush，关窗框会短暂收起；这时不能让失败框插进来闪一下。
  const closing = useSyncExternalStore(
    store.subscribe,
    store.closeInProgress,
    store.closeInProgress,
  );

  return (
    <ConfirmDialog
      open={failure !== null && !closing}
      title={failure === null ? "保存失败" : `《${failure.title}》存不进去`}
      description={failure?.message}
      confirmLabel="重试"
      cancelLabel="取消"
      onConfirm={() => store.retry()}
      onCancel={() => store.dismiss()}
    />
  );
}
