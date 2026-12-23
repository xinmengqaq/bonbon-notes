import type { DeleteItemTarget, ItemTarget, NoteTarget } from "../shared/types.ts";
import type { CreateInput } from "./mutation.ts";

function validNoteTarget(target: unknown): target is NoteTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<NoteTarget>;
  return (
    typeof item.id === "string" &&
    item.id !== "" &&
    typeof item.path === "string" &&
    item.path !== "" &&
    typeof item.baseMtime === "number" &&
    Number.isFinite(item.baseMtime) &&
    item.baseMtime > 0
  );
}

function validItemTarget(target: unknown): target is ItemTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<ItemTarget>;
  if (item.kind === "folder") {
    return (
      validRelPath(item.path) &&
      (item.id === undefined || item.id === "") &&
      (item.baseMtime === undefined || item.baseMtime === 0) &&
      (item.fingerprint === undefined ||
        (typeof item.fingerprint === "string" && item.fingerprint !== ""))
    );
  }
  if (item.kind !== undefined) {
    return false;
  }
  return validNoteTarget(target) && item.fingerprint === undefined;
}

export function itemTargetsOf(
  targets: readonly ItemTarget[],
  requireFolderFingerprint: boolean,
): ItemTarget[] | null {
  if (!Array.isArray(targets) || targets.length === 0) {
    return null;
  }
  const out: ItemTarget[] = [];
  for (const target of targets) {
    if (!validItemTarget(target)) {
      return null;
    }
    if (target.kind === "folder") {
      if (requireFolderFingerprint && (target.fingerprint === undefined || target.fingerprint === "")) {
        return null;
      }
      out.push(
        target.fingerprint === undefined
          ? { kind: "folder", path: target.path }
          : { kind: "folder", path: target.path, fingerprint: target.fingerprint },
      );
      continue;
    }
    out.push({ id: target.id!, path: target.path, baseMtime: target.baseMtime! });
  }
  return out;
}

export function validStringArray(value: unknown, relativePaths: boolean): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === "string" && entry !== "" && (!relativePaths || validRelPath(entry)),
    )
  );
}

export function validDeleteTarget(target: unknown): target is DeleteItemTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<DeleteItemTarget>;
  if (item.kind === "folder") {
    return (
      validRelPath(item.path) &&
      typeof item.fingerprint === "string" &&
      item.fingerprint !== "" &&
      (item.id === undefined || item.id === "") &&
      (item.baseMtime === undefined || item.baseMtime === 0)
    );
  }
  if (item.kind !== undefined) {
    return false;
  }
  return validNoteTarget(target) && item.fingerprint === undefined;
}

export function targetKey(id: string, path: string): string {
  return `${path}\u0000${id}`;
}

export function validGen(gen: number): boolean {
  return Number.isFinite(gen) && gen > 0;
}

/** 库根相对目录/文件路径：非空、正斜杠分段、无越界段、无协议或控制字符。 */
export function validRelPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.endsWith("/")
  ) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** 目录参数：空串或 "." 表示库根，其余必须是合法相对路径；非法返回 null。 */
export function folderPathArg(value: unknown): string | null {
  if (value === "" || value === ".") {
    return "";
  }
  return validRelPath(value) ? value : null;
}

export function validCreateInput(value: unknown): value is CreateInput {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const input = value as Partial<CreateInput>;
  if (
    typeof input.title !== "string" ||
    !Array.isArray(input.tags) ||
    !input.tags.every((tag) => typeof tag === "string")
  ) {
    return false;
  }
  if (input.cover !== undefined) {
    if (
      input.cover === null ||
      typeof input.cover !== "object" ||
      typeof input.cover.data !== "string"
    ) {
      return false;
    }
  }
  return input.body === undefined || typeof input.body === "string";
}

/**
 * 校验并去重请求目标：同一 (id, path) 只保留第一条，证据不一致按非法输入拒绝；
 * 返回新对象数组，调用方后续不会改到调用方持有的目标快照。
 */
export function uniqueTargets(targets: readonly NoteTarget[]): NoteTarget[] | null {
  if (!Array.isArray(targets)) {
    return null;
  }
  const seen = new Map<string, NoteTarget>();
  const unique: NoteTarget[] = [];
  for (const target of targets) {
    if (!validNoteTarget(target)) {
      return null;
    }
    const key = targetKey(target.id, target.path);
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (existing.baseMtime !== target.baseMtime) {
        return null;
      }
      continue;
    }
    const item: NoteTarget = {
      id: target.id,
      path: target.path,
      baseMtime: target.baseMtime,
    };
    seen.set(key, item);
    unique.push(item);
  }
  return unique;
}
