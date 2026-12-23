import { messageOf } from "../../shared/errors.ts";

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/** 成功响应只能是库内相对路径：拒绝协议地址、绝对路径、反斜杠与路径穿越。 */
export function isRelativeMediaPath(value: unknown): value is string {
  if (typeof value !== "string" || value === "" || value !== value.trim()) {
    return false;
  }
  if (hasControlChar(value) || value.includes("\\")) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("/")) {
    return false;
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

export function readAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result !== "string") {
        reject(new Error("read failed"));
        return;
      }
      const comma = reader.result.indexOf(",");
      resolve(comma < 0 ? reader.result : reader.result.slice(comma + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error("read failed"));
    reader.readAsDataURL(blob);
  });
}

/** 从保存结果里取失败码与文案；形状不对按桥失败处理。 */
export function failureOf(value: unknown): { code: number; message: string } {
  if (value !== null && typeof value === "object") {
    const raw = value as { code?: unknown; message?: unknown };
    const code = typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : 0;
    if (typeof raw.message === "string" && raw.message !== "") {
      return { code, message: raw.message };
    }
    return { code, message: messageOf(code) };
  }
  return { code: 0, message: messageOf(undefined) };
}

export function failureCodeOf(value: unknown): number | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const raw = value as { ok?: unknown; code?: unknown };
  if (raw.ok === true) {
    return null;
  }
  return typeof raw.code === "number" && Number.isFinite(raw.code) ? raw.code : 0;
}
