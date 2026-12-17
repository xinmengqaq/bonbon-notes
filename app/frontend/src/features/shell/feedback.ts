import type { Failed } from "../../shared/call.ts";

/**
 * 一次性操作失败的访问出口：回滚失败（2008）要求用户停下处理、不能自动消失，
 * 留在确认框；其余纯告知的失败走 Toast。这里只决定载体，不复制错误文案。
 */
export type FailureFeedback =
  | { carrier: "toast"; message: string }
  | { carrier: "dialog"; title: string; message: string };

export function failureFeedback(
  title: string,
  failure: Pick<Failed, "code" | "message">,
): FailureFeedback {
  if (failure.code === 2008) {
    return { carrier: "dialog", title, message: failure.message };
  }
  return { carrier: "toast", message: `${title}：${failure.message}` };
}
