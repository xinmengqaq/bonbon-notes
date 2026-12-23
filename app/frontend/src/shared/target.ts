/*
 * 笔记目标的身份键：路径唯一标识物理文件，再带上 id，避免同一路径换身份或同 id 多份时混用。
 * 页签、草稿与自动保存都以它作键；写请求只带捕获的 NoteTarget，不按 id 猜路径。
 */
import type { Note, NoteRef, NoteTarget } from "./types.ts";

// Windows 路径不能包含 |，用它分隔既可读又能保证路径段唯一；NUL 不适合出现在 DOM 属性里。
const SEP = "|";

export function noteKey(ref: NoteRef): string {
  return `${ref.path}${SEP}${ref.id}`;
}

export function parseNoteKey(key: string): NoteRef | null {
  const cut = key.indexOf(SEP);
  if (cut <= 0) {
    return null;
  }
  const path = key.slice(0, cut);
  const id = key.slice(cut + 1);
  return path === "" || id === "" ? null : { id, path };
}

export function targetOfNote(note: Pick<Note,"id"|"path"|"mtime">): NoteTarget {
  return { id: note.id, path: note.path, baseMtime: note.mtime };
}
