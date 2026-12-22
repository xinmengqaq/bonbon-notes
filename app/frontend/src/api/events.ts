import { noteOf } from "../shared/note.ts";
import type { MediaEvent, Note, NoteRef } from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";

/** 后端 watch 事件里的一条变化。 */
export type ChangeKind = "added" | "updated" | "removed";

/**
 * 副本已经按外部改动更新完的变化，交给 app 带到工作区、编辑器与自动保存。
 * updated 带 draftKept 表示这一篇有未保存草稿、外部只改了路径或元数据，草稿没被碰；
 * previousPath 是同一身份一对一改名的旧路径；previousId 表示同路径换了身份，旧身份失效。
 */
export type AppliedChange =
  | { kind: "added"; note: Note; previousId?: string }
  | {
      kind: "updated";
      note: Note;
      draftKept: boolean;
      previousPath?: string;
      previousId?: string;
    }
  | { kind: "removed"; id: string; path: string };

/** 后端事件源；api/index.ts 传 generated 里的 events.watchChange，测试传假的。 */
export interface EventSource<T = unknown> {
  on(listener: (payload: T) => void): () => void;
}

export interface EventDeps {
  /** 这一目标现在有没有未保存草稿（dirty / saving / failed）。 */
  hasDraft(ref: NoteRef): boolean;
  /** 副本改完之后通知 app；app 据此把变化带到编辑器、页签与自动保存。 */
  onApplied(change: AppliedChange): void;
  /**
   * 有草稿时遇到正文不同的外部改动或文件消失：不改副本、不动草稿，
   * 只把最新磁盘侧笔记（消失时为 null）交给根层留存为冲突线索。
   */
  onDraftConflict?(ref: NoteRef, disk: Note | null): void;
  /** 每条属于当前库代际的 watch 事件到达后调用（无论副本是否变化）；根层据此重取目录列表。 */
  onEvent?(): void;
}

export interface Events {
  /** 订阅后端事件，更新笔记副本；返回退订函数。 */
  start(deps: EventDeps): () => void;
  /** 把一条事件应用到副本；测试也直接调它。 */
  apply(
    payload: unknown,
    hasDraft: (ref: NoteRef) => boolean,
    onDraftConflict?: (ref: NoteRef, disk: Note | null) => void,
  ): AppliedChange | null;
}

/** 外部图片失效通知的订阅器；只接受当前会话代际与合法库内相对路径。 */
export interface MediaEvents {
  start(listener: (event: MediaEvent) => void): () => void;
}

/** 内部媒体前缀不会走外部失效通知；前端再拒一次，避免异常载荷让内部路径被当外部候选刷新。 */
const INTERNAL_MEDIA_PREFIXES = ["media", "covers", ".bonbon-notes/media", ".bonbon-notes/covers"];

/** 检查外部媒体事件的路径是库内相对路径（不猜路径、不接受越界、协议地址或内部媒体前缀）。 */
function isLibraryPath(path: string): boolean {
  if (path === "" || path.includes("\\") || path.startsWith("/")) {
    return false;
  }
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(path)) {
    return false;
  }
  if (!path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..")) {
    return false;
  }
  const lower = path.toLowerCase();
  return !INTERNAL_MEDIA_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`),
  );
}

function isGen(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

/**
 * 外部改动的订阅与副本更新。磁盘是权威：
 * 只接受当前会话代际的事件；按路径处理同 id 多份，removed 只移除指定路径，
 * updated 用 previousPath 显式迁移旧路径；同路径换 id 视为旧身份失效，不猜测配对。
 * 没有草稿的笔记直接换成最新副本；有草稿的笔记保住草稿，只有外部正文与副本正文相同时
 * （纯改名/改标签/换封面）才更新副本的路径与元数据，正文不同或文件被删就整条忽略。
 */
export function createEvents<T = unknown>(
  cache: NoteCache,
  source: EventSource<T>,
  currentGen: () => number,
  onEventTarget?: (id: string, paths: readonly string[]) => void,
): Events {
  function apply(
    payload: unknown,
    hasDraft: (ref: NoteRef) => boolean,
    onDraftConflict?: (ref: NoteRef, disk: Note | null) => void,
  ): AppliedChange | null {
    if (payload === null || typeof payload !== "object") {
      return null;
    }
    const raw = payload as {
      kind?: unknown;
      gen?: unknown;
      note?: unknown;
      id?: unknown;
      path?: unknown;
      previousPath?: unknown;
    };
    if (!isGen(raw.gen) || raw.gen !== currentGen()) {
      return null;
    }
    if (raw.kind === "removed") {
      const id = typeof raw.id === "string" ? raw.id : "";
      const path = typeof raw.path === "string" ? raw.path : "";
      if (id === "" || path === "") {
        return null;
      }
      if (raw.previousPath !== undefined && typeof raw.previousPath !== "string") {
        return null;
      }
      const previousPath =
        typeof raw.previousPath === "string" && raw.previousPath !== ""
          ? raw.previousPath
          : undefined;
      // 外部事件先让旧路径的本地成功映射失效；即使随后因草稿冲突不改副本，也不再跨路径解析。
      onEventTarget?.(id, previousPath === undefined ? [path] : [path, previousPath]);
      const existing = cache.get(path);
      if (existing === undefined || existing.id !== id) {
        return null;
      }
      if (hasDraft({ id, path })) {
        onDraftConflict?.({ id, path }, null);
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
    if (typeof raw.path !== "string" || raw.path === "" || raw.path !== note.path) {
      return null;
    }
    if (raw.previousPath !== undefined) {
      if (typeof raw.previousPath !== "string" || raw.previousPath === "") {
        return null;
      }
    }
    const previousPath =
      typeof raw.previousPath === "string" && raw.previousPath !== note.path
        ? raw.previousPath
        : undefined;
    // 外部事件先让旧路径的本地成功映射失效；冲突线索路径不改副本也一样失效。
    onEventTarget?.(note.id, previousPath === undefined ? [note.path] : [note.path, previousPath]);

    if (raw.kind === "updated") {
      if (previousPath !== undefined) {
        const oldRef = { id: note.id, path: previousPath };
        const old = cache.get(previousPath);
        if (old !== undefined && old.id !== note.id) {
          return null;
        }
        const existingNew = cache.get(note.path);
        if (existingNew !== undefined && existingNew.id !== note.id) {
          return null;
        }
        if (hasDraft(oldRef)) {
          const base = old === undefined ? undefined : (cache.confirmed(oldRef)?.body ?? old.body);
          if (base === undefined || base !== note.body) {
            onDraftConflict?.(oldRef, note);
            return null;
          }
          cache.rename(previousPath, note);
          return { kind: "updated", note, draftKept: true, previousPath };
        }
        cache.rename(previousPath, note);
        return { kind: "updated", note, draftKept: false, previousPath };
      }

      const existing = cache.get(note.path);
      if (existing !== undefined && existing.id !== note.id) {
        cache.add(note);
        return {
          kind: "updated",
          note,
          draftKept: false,
          previousId: existing.id,
        };
      }
      if (existing === undefined) {
        cache.add(note);
        return { kind: "updated", note, draftKept: false };
      }
      if (hasDraft({ id: note.id, path: note.path })) {
        const ref: NoteRef = { id: note.id, path: note.path };
        const base = cache.confirmed(ref)?.body ?? existing.body;
        if (base === note.body) {
          cache.add(note);
          return { kind: "updated", note, draftKept: true };
        }
        onDraftConflict?.(ref, note);
        return null;
      }
      cache.add(note);
      return { kind: "updated", note, draftKept: false };
    }

    // added
    if (previousPath !== undefined) {
      return null;
    }
    const existing = cache.get(note.path);
    if (existing !== undefined && existing.id !== note.id) {
      cache.add(note);
      return { kind: "added", note, previousId: existing.id };
    }
    if (existing !== undefined) {
      if (hasDraft({ id: note.id, path: note.path })) {
        onDraftConflict?.({ id: note.id, path: note.path }, note);
        return null;
      }
      cache.add(note);
      return { kind: "updated", note, draftKept: false };
    }
    cache.add(note);
    return { kind: "added", note };
  }

  return {
    apply,

    start(deps) {
      return source.on((payload) => {
        if (deps.onEvent !== undefined) {
          const raw = payload !== null && typeof payload === "object"
            ? (payload as { gen?: unknown }).gen
            : undefined;
          if (isGen(raw) && raw === currentGen()) {
            deps.onEvent();
          }
        }
        const change = apply(payload, deps.hasDraft, deps.onDraftConflict);
        if (change !== null) {
          deps.onApplied(change);
        }
      });
    },
  };
}

/**
 * 外部图片失效事件的订阅：只交给页面当前代际的合法库内相对路径；
 * 换库、解绑或旧会话的迟到事件直接丢弃，不改副本、草稿或撤销历史。
 */
export function createMediaEvents<T = unknown>(
  source: EventSource<T>,
  currentGen: () => number,
): MediaEvents {
  return {
    start(listener) {
      return source.on((payload) => {
        if (payload === null || typeof payload !== "object") {
          return;
        }
        const raw = payload as { path?: unknown; gen?: unknown };
        if (!isGen(raw.gen) || raw.gen !== currentGen()) {
          return;
        }
        if (typeof raw.path !== "string" || !isLibraryPath(raw.path)) {
          return;
        }
        listener({ path: raw.path, gen: raw.gen });
      });
    },
  };
}
