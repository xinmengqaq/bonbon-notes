import type { Note } from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";

/** 后端 watch 事件里的一条变化。 */
export type ChangeKind = "added" | "updated" | "removed";

/**
 * 副本已经按外部改动更新完的变化，交给 app 带到工作区、编辑器与自动保存。
 * updated 带 draftKept 表示这一篇有未保存草稿、外部只改了路径或元数据，草稿没被碰。
 */
export type AppliedChange =
  | { kind: "added"; note: Note }
  | { kind: "updated"; note: Note; draftKept: boolean }
  | { kind: "removed"; id: string; path: string };

/** 后端事件源；api/index.ts 传 generated 里的 events.watchChange，测试传假的。 */
export interface EventSource<T = unknown> {
  on(listener: (payload: T) => void): () => void;
}

export interface EventDeps {
  /** 这一篇现在有没有未保存草稿（dirty / saving / failed）。 */
  hasDraft(id: string): boolean;
  /** 副本改完之后通知 app；app 据此把变化带到编辑器、页签与自动保存。 */
  onApplied(change: AppliedChange): void;
}

export interface Events {
  /** 订阅后端事件，更新笔记副本；返回退订函数。 */
  start(deps: EventDeps): () => void;
  /** 把一条事件应用到副本；测试也直接调它。 */
  apply(payload: unknown, hasDraft: (id: string) => boolean): AppliedChange | null;
}

function noteOf(data: unknown): Note | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const note = data as Partial<Note>;
  if (
    typeof note.id !== "string" ||
    typeof note.title !== "string" ||
    typeof note.path !== "string" ||
    typeof note.body !== "string" ||
    typeof note.mtime !== "number" ||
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

/**
 * 外部改动的订阅与副本更新。磁盘是权威：
 * 没有草稿的笔记直接换成最新副本；有草稿的笔记保住草稿，只有外部正文与副本正文相同时
 * （纯改名/改标签/换封面）才更新副本的路径与元数据，正文不同或文件被删就整条忽略，
 * 这样下一次 SaveBody 仍拿旧 baseMtime 去撞后端的外部改动检查，不会盖掉外部文件。
 */
export function createEvents<T = unknown>(cache: NoteCache, source: EventSource<T>): Events {
  function apply(payload: unknown, hasDraft: (id: string) => boolean): AppliedChange | null {
    if (payload === null || typeof payload !== "object") {
      return null;
    }
    const raw = payload as { kind?: unknown; note?: unknown; id?: unknown; path?: unknown };
    if (raw.kind === "removed") {
      const id = typeof raw.id === "string" ? raw.id : "";
      const path = typeof raw.path === "string" ? raw.path : "";
      if (id === "" || path === "") {
        return null;
      }
      if (hasDraft(id)) {
        return null;
      }
      return cache.remove(path, id) ? { kind: "removed", id, path } : null;
    }
    if (raw.kind !== "added" && raw.kind !== "updated") {
      return null;
    }
    const note = noteOf(raw.note);
    if (note === null) {
      return null;
    }
    if (raw.kind === "updated") {
      if (hasDraft(note.id)) {
        const existing = cache.getById(note.id);
        if (existing !== undefined && existing.body === note.body) {
          cache.replace(note);
          return { kind: "updated", note, draftKept: true };
        }
        return null;
      }
      cache.replace(note);
      return { kind: "updated", note, draftKept: false };
    }
    if (cache.getById(note.id) !== undefined && hasDraft(note.id)) {
      return null;
    }
    cache.add(note);
    return { kind: "added", note };
  }

  return {
    apply,

    start(deps) {
      return source.on((payload) => {
        const change = apply(payload, deps.hasDraft);
        if (change !== null) {
          deps.onApplied(change);
        }
      });
    },
  };
}
