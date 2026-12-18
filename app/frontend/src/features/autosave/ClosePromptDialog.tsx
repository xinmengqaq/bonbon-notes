import { useSyncExternalStore } from "react";
import { ConfirmDialog } from "../../ui-kit/index.ts";
import type { AutosaveStore } from "./store.ts";

/** 关窗前保存失败的确认框；用户点哪个按钮，后端拿到的就是哪个回答。 */
export function ClosePromptDialog({ store }: { store: AutosaveStore }) {
  const asking = useSyncExternalStore(store.subscribe, store.closePrompt, store.closePrompt);

  return (
    <ConfirmDialog
      open={asking}
      title="这篇笔记没能保存"
      description="现在关闭会丢掉最近的修改。"
      confirmLabel="重试"
      cancelLabel="取消"
      alternateAction={{
        label: "放弃修改并关闭",
        danger: true,
        onClick: () => store.answerClose("close"),
      }}
      onConfirm={() => store.answerClose("retry")}
      onCancel={() => store.answerClose("cancel")}
    />
  );
}
