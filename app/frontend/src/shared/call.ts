import type { Result } from "../generated/mygo.ts";
import { messageOf } from "./errors.ts";

/** code 0 表示桥本身出错，不是后端给的码。 */
export interface Failed {
  ok: false;
  code: number;
  message: string;
}

export interface Succeeded<T> {
  ok: true;
  data: T;
}

export type Outcome<T> = Succeeded<T> | Failed;

/** 错误码 + detail → 提示文字；默认沿用保存/通用文案，目录入口传 directoryMessageOf。 */
export type MessageResolver = (code: number | undefined, detail?: string) => string;

/**
 * call 是唯一解返回信封的地方：桥出错和 ok:false 都归成失败，调用方因此不用 try/catch。
 * 成功但没有 data 时归一成 null，调用方不用区分 undefined 和 null；但必须检查 ok。
 */
export async function call<T>(
  request: Result | Promise<Result>,
  resolveMessage: MessageResolver = messageOf,
): Promise<Outcome<T>> {
  try {
    const result = await request;
    if (result.ok) {
      return { ok: true, data: (result.data ?? null) as T };
    }
    return { ok: false, code: result.code ?? 0, message: resolveMessage(result.code, result.detail) };
  } catch {
    return { ok: false, code: 0, message: resolveMessage(undefined) };
  }
}
