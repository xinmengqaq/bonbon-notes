/*
 * 笔记目标的身份键：路径唯一标识物理文件。
 * 页签、草稿与自动保存都以它作键；写请求只带捕获的 NoteTarget。
 */
import type { Note, NoteRef, NoteTarget } from "./types.ts";

export function noteKey(ref: NoteRef): string {
  return ref.path;
}

export function targetOfNote(note: Pick<Note, "path" | "mtime">): NoteTarget {
  return { path: note.path, baseMtime: note.mtime };
}
