import { noteOf } from "../shared/note.ts";
import type {
  CopiedFolder,
  CreateFolderData,
  DeletedItem,
  InspectFolderData,
  MovedItem,
  Note,
  NoteTarget,
  PrecheckItem,
  PrecheckItemsData,
} from "../shared/types.ts";
import { validRelPath, validStringArray, targetKey } from "./directory-targets.ts";

export function precheckItemsOf(data: unknown): PrecheckItemsData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = data as { items?: unknown; conflicts?: unknown; referencedBy?: unknown };
  if (!Array.isArray(raw.items)) {
    return null;
  }
  const items: PrecheckItem[] = [];
  for (const entry of raw.items) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "note" && kind !== "folder") {
      return null;
    }
    if (typeof item.path !== "string" || !validRelPath(item.path)) {
      return null;
    }
    if (typeof item.target !== "string" || !validRelPath(item.target)) {
      return null;
    }
    if (typeof item.notes !== "number" || !Number.isInteger(item.notes) || item.notes < 0) {
      return null;
    }
    if (item.noop !== undefined && typeof item.noop !== "boolean") {
      return null;
    }
    if (item.conflict !== undefined && typeof item.conflict !== "boolean") {
      return null;
    }
    if (item.id !== undefined && typeof item.id !== "string") {
      return null;
    }
    if (
      item.otherFiles !== undefined &&
      (typeof item.otherFiles !== "number" ||
        !Number.isInteger(item.otherFiles) ||
        item.otherFiles < 0)
    ) {
      return null;
    }
    if (
      item.subfolders !== undefined &&
      (typeof item.subfolders !== "number" ||
        !Number.isInteger(item.subfolders) ||
        item.subfolders < 0)
    ) {
      return null;
    }
    if (item.unresolved !== undefined && !validStringArray(item.unresolved, true)) {
      return null;
    }
    if (kind === "folder") {
      if (typeof item.fingerprint !== "string" || item.fingerprint === "") {
        return null;
      }
    } else if (item.fingerprint !== undefined) {
      return null;
    }
    const parsed: PrecheckItem = {
      kind,
      path: item.path,
      target: item.target,
      notes: item.notes,
    };
    if (typeof item.id === "string") {
      parsed.id = item.id;
    }
    if (item.noop === true) {
      parsed.noop = true;
    }
    if (item.conflict === true) {
      parsed.conflict = true;
    }
    if (typeof item.otherFiles === "number") {
      parsed.otherFiles = item.otherFiles;
    }
    if (typeof item.subfolders === "number") {
      parsed.subfolders = item.subfolders;
    }
    if (typeof item.fingerprint === "string") {
      parsed.fingerprint = item.fingerprint;
    }
    if (Array.isArray(item.unresolved)) {
      parsed.unresolved = [...item.unresolved];
    }
    items.push(parsed);
  }
  const result: PrecheckItemsData = { items };
  if (raw.conflicts !== undefined) {
    if (!validStringArray(raw.conflicts, true)) {
      return null;
    }
    result.conflicts = [...raw.conflicts];
  }
  if (raw.referencedBy !== undefined) {
    if (!validStringArray(raw.referencedBy, true)) {
      return null;
    }
    result.referencedBy = [...raw.referencedBy];
  }
  return result;
}

export function movedItemsOf(data: unknown): MovedItem[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { moved?: unknown }).moved;
  if (!Array.isArray(raw)) {
    return null;
  }
  const moved: MovedItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "note" && kind !== "folder") {
      return null;
    }
    if (typeof item.from !== "string" || !validRelPath(item.from)) {
      return null;
    }
    if (typeof item.to !== "string" || !validRelPath(item.to)) {
      return null;
    }
    if (item.noop !== undefined && typeof item.noop !== "boolean") {
      return null;
    }
    const noop = item.noop === true;
    if (noop && item.from !== item.to) {
      return null;
    }
    if (kind === "folder") {
      if ((item.id !== undefined && item.id !== "") || item.note !== undefined) {
        return null;
      }
      moved.push(
        noop
          ? { kind, from: item.from, to: item.to, noop: true }
          : { kind, from: item.from, to: item.to },
      );
      continue;
    }
    if (typeof item.id !== "string" || item.id === "") {
      return null;
    }
    const note = noteOf(item.note);
    if (note === null || note.id !== item.id || note.path !== item.to) {
      return null;
    }
    const parsed: MovedItem = { kind, id: item.id, from: item.from, to: item.to, note };
    if (noop) {
      parsed.noop = true;
    }
    moved.push(parsed);
  }
  return moved;
}

export function copiedFoldersOf(data: unknown): CopiedFolder[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { folders?: unknown }).folders;
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const folders: CopiedFolder[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const folder = entry as Partial<CopiedFolder>;
    if (
      typeof folder.from !== "string" ||
      !validRelPath(folder.from) ||
      typeof folder.to !== "string" ||
      !validRelPath(folder.to)
    ) {
      return null;
    }
    folders.push({ from: folder.from, to: folder.to });
  }
  return folders;
}

export function foldersOf(data: unknown): string[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { dirs?: unknown }).dirs;
  if (!Array.isArray(raw)) {
    return null;
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!validRelPath(entry) || seen.has(entry)) {
      return null;
    }
    seen.add(entry);
    dirs.push(entry);
  }
  return dirs;
}

export function createdFolderOf(data: unknown): CreateFolderData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const path = (data as { path?: unknown }).path;
  return validRelPath(path) ? { path } : null;
}

export function inspectFolderOf(data: unknown): InspectFolderData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const { notes, otherFiles, subfolders, fingerprint } = data as {
    notes?: unknown;
    otherFiles?: unknown;
    subfolders?: unknown;
    fingerprint?: unknown;
  };
  if (
    typeof notes !== "number" ||
    !Number.isInteger(notes) ||
    notes < 0 ||
    typeof otherFiles !== "number" ||
    !Number.isInteger(otherFiles) ||
    otherFiles < 0 ||
    typeof subfolders !== "number" ||
    !Number.isInteger(subfolders) ||
    subfolders < 0 ||
    typeof fingerprint !== "string" ||
    fingerprint === ""
  ) {
    return null;
  }
  return { notes, otherFiles, subfolders, fingerprint };
}

export function notesOf(data: unknown): Note[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { notes?: unknown }).notes;
  if (!Array.isArray(raw)) {
    return null;
  }
  const notes: Note[] = [];
  for (const entry of raw) {
    const note = noteOf(entry);
    if (note === null) {
      return null;
    }
    notes.push(note);
  }
  return notes;
}

export function pathWithinFolder(child: string, folder: string): boolean {
  return child.length > folder.length && child.startsWith(`${folder}/`);
}

/** 成功响应必须只包含请求过的目标；形状不对或夹带别的对象都按畸形失败，不碰副本。 */
export function deletedOf(
  data: unknown,
  requestedNotes: ReadonlySet<string>,
  requestedFolders: ReadonlySet<string>,
): DeletedItem[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { deleted?: unknown }).deleted;
  if (!Array.isArray(raw)) {
    return null;
  }
  const deleted: DeletedItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Partial<DeletedItem>;
    if (item.kind === "folder") {
      if (
        typeof item.id !== "string" ||
        item.id !== "" ||
        typeof item.path !== "string" ||
        item.path === "" ||
        !requestedFolders.has(item.path)
      ) {
        return null;
      }
      deleted.push({ id: "", path: item.path, kind: "folder" });
      continue;
    }
    if (item.kind !== undefined) {
      return null;
    }
    if (
      typeof item.id !== "string" ||
      item.id === "" ||
      typeof item.path !== "string" ||
      item.path === "" ||
      !requestedNotes.has(targetKey(item.id, item.path))
    ) {
      return null;
    }
    for (const folder of requestedFolders) {
      if (pathWithinFolder(item.path, folder)) {
        return null;
      }
    }
    deleted.push({ id: item.id, path: item.path });
  }
  return deleted;
}

/** 复制响应必须是每个源目标对应的新身份与新路径，且彼此不重复、不占用源对象。 */
export function duplicatedNotesOf(
  data: unknown,
  requested: readonly NoteTarget[],
): Note[] | null {
  const notes = notesOf(data);
  if (notes === null || notes.length !== requested.length) {
    return null;
  }
  const sourceIds = new Set(requested.map((target) => target.id));
  const sourcePaths = new Set(requested.map((target) => target.path));
  const newIds = new Set<string>();
  const newPaths = new Set<string>();
  for (const note of notes) {
    if (
      note.id === "" ||
      note.path === "" ||
      sourceIds.has(note.id) ||
      sourcePaths.has(note.path) ||
      newIds.has(note.id) ||
      newPaths.has(note.path)
    ) {
      return null;
    }
    newIds.add(note.id);
    newPaths.add(note.path);
  }
  return notes;
}
