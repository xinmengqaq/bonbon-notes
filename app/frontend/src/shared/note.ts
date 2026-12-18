import type { Note } from "./types.ts";

/** 校验桥/事件载荷里的整篇 Note 形状；形状不完整的值不能拿来换副本。 */
export function noteOf(value: unknown): Note | null {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const note = value as Partial<Note>;
  if (
    typeof note.id !== "string" ||
    typeof note.title !== "string" ||
    typeof note.path !== "string" ||
    typeof note.body !== "string" ||
    typeof note.mtime !== "number" ||
    !Number.isFinite(note.mtime) ||
    !Array.isArray(note.tags) ||
    !note.tags.every((tag) => typeof tag === "string") ||
    typeof note.created !== "string" ||
    typeof note.updated !== "string"
  ) {
    return null;
  }
  if (note.cover !== undefined && typeof note.cover !== "string") {
    return null;
  }
  return note as Note;
}
