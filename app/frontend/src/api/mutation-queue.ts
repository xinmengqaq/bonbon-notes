import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteKey, parseNoteKey } from "../shared/target.ts";
import type { NoteTarget } from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";

export function failure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

export function validTarget(target: NoteTarget): boolean {
  return (
    typeof target.id === "string" &&
    target.id !== "" &&
    typeof target.path === "string" &&
    target.path !== "" &&
    typeof target.baseMtime === "number" &&
    Number.isFinite(target.baseMtime) &&
    target.baseMtime > 0
  );
}

interface QueueEntry {
  key: string;
  pending: Promise<unknown> | null;
  target: NoteTarget;
  /** 已排队但尚未收尾的任务数；归零前不能复用队列条目里的旧目标版本。 */
  pendingCount: number;
}

export function createMutationQueue(cache: NoteCache, currentGen: () => number) {
  const queues = new Map<string, QueueEntry>();
  /** 本会话本地成功写入后的目标映射；值是最近一次本地成功的路径与版本。 */
  const localTargets = new Map<string, NoteTarget>();
  let mappedGen: number | null = null;
  /** 本地写缓存期间屏蔽订阅失效，避免把自己刚应用的确认副本当成外部推进。 */
  let localCacheWrites = 0;

  function syncGen(): number {
    const gen = currentGen();
    if (gen !== mappedGen) {
      mappedGen = gen;
      localTargets.clear();
    }
    return gen;
  }

  function syncMappedPaths(paths: readonly string[]): void {
    for (const [key, mapped] of localTargets) {
      const ref = parseNoteKey(key);
      if (ref === null || paths.includes(ref.path) || paths.includes(mapped.path)) {
        localTargets.delete(key);
      }
    }
  }

  /** 外部事件/重载/放弃后调用；只让指定身份或路径的旧映射失效。 */
  function invalidateTargets(id?: string, paths: readonly string[] = []): void {
    syncGen();
    if (id === undefined && paths.length === 0) {
      localTargets.clear();
      return;
    }
    if (id !== undefined) {
      for (const [key, mapped] of localTargets) {
        const ref = parseNoteKey(key);
        if (mapped.id === id || (ref !== null && ref.id === id)) {
          localTargets.delete(key);
        }
      }
    }
    if (paths.length > 0) {
      syncMappedPaths(paths);
    }
  }

  cache.subscribe((change) => {
    if (change.kind === "load") {
      // 整库快照是新的确认状态：本地成功映射跨库/跨重载不再可信。
      localTargets.clear();
      return;
    }
    if (localCacheWrites > 0) {
      return;
    }
    if (change.kind === "move") {
      syncMappedPaths([change.previousPath, change.path]);
      return;
    }
    syncMappedPaths([change.path]);
  });

  function localCacheWrite<T>(fn: () => T): T {
    localCacheWrites += 1;
    try {
      return fn();
    } finally {
      localCacheWrites -= 1;
    }
  }

  function resolveTarget(target: NoteTarget): NoteTarget {
    syncGen();
    if (!validTarget(target)) {
      return target;
    }
    const mapped = localTargets.get(noteKey(target));
    if (mapped === undefined || mapped.id !== target.id || mapped.baseMtime < target.baseMtime) {
      return target;
    }
    // 映射路径仍是该目标当前确认副本且版本相符，才允许沿用旧的本地成功结果。
    const mappedNote = cache.confirmed({ id: mapped.id, path: mapped.path });
    if (mappedNote === undefined || mappedNote.mtime !== mapped.baseMtime) {
      return target;
    }
    if (mapped.path !== target.path) {
      // 旧路径重新成为该 id 的确认副本后，旧快照不能再跨路径解析到改名后的文件。
      const oldPath = cache.confirmed({ id: target.id, path: target.path });
      if (oldPath !== undefined) {
        return target;
      }
    }
    return { ...mapped };
  }

  function rememberSaved(gen: number, previous: NoteTarget, saved: NoteTarget): void {
    if (gen <= 0 || currentGen() !== gen) {
      return;
    }
    syncGen();
    for (const [key, mapped] of localTargets) {
      if (mapped.id === saved.id && mapped.path === previous.path) {
        localTargets.set(key, { ...saved });
      }
    }
    localTargets.set(noteKey({ id: saved.id, path: previous.path }), { ...saved });
    localTargets.set(noteKey(saved), { ...saved });
  }

  function forgetLocalTarget(gen: number, target: NoteTarget): void {
    if (gen <= 0 || currentGen() !== gen) {
      return;
    }
    syncGen();
    localTargets.delete(noteKey({ id: target.id, path: target.path }));
    for (const [key, mapped] of localTargets) {
      if (mapped.id === target.id && mapped.path === target.path) {
        localTargets.delete(key);
      }
    }
  }

  function updateEntryTarget(entry: QueueEntry, next: NoteTarget): void {
    entry.target = { ...next };
    const nextKey = noteKey(next);
    if (entry.key === nextKey) {
      return;
    }
    if (queues.get(entry.key) === entry) {
      queues.delete(entry.key);
    }
    entry.key = nextKey;
    queues.set(nextKey, entry);
  }

  function enqueue<T>(
    initial: NoteTarget,
    run: (current: () => NoteTarget, update: (next: NoteTarget) => void) => Promise<Outcome<T>>,
  ): Promise<Outcome<T>> {
    const start = resolveTarget(initial);
    const key = noteKey(start);
    let entry = queues.get(key);
    if (entry === undefined) {
      entry = { key, pending: null, target: { ...start }, pendingCount: 0 };
      queues.set(key, entry);
    } else if (entry.pendingCount === 0) {
      // 上一个操作已结束但清理尚未跑到：新操作必须从本次解析结果重新开始，不能借用旧版本。
      entry.pending = null;
      entry.target = { ...start };
    }
    const activeEntry = entry;
    activeEntry.pendingCount += 1;
    const execute = (): Promise<Outcome<T>> =>
      run(
        () => {
          const latest = resolveTarget(activeEntry.target);
          updateEntryTarget(activeEntry, latest);
          return { ...activeEntry.target };
        },
        (next) => {
          updateEntryTarget(activeEntry, next);
        },
      ).catch(() => failure<T>());
    // 前面没人排队时当场开始：请求仍在调用栈里发出，和排队前一样。
    const task =
      activeEntry.pending === null
        ? execute()
        : activeEntry.pending.then(execute, execute);
    const tail = task.then(
      () => undefined,
      () => undefined,
    );
    activeEntry.pending = tail;
    const settle = (): void => {
      activeEntry.pendingCount -= 1;
      if (activeEntry.pendingCount > 0) {
        return;
      }
      activeEntry.pending = null;
      if (queues.get(activeEntry.key) === activeEntry) {
        queues.delete(activeEntry.key);
      }
    };
    // 在结果交给调用方前同步收尾，紧接着发起的新操作不会复用已完成条目的旧目标。
    task.then(settle, settle);
    return task;
  }

  return { rememberSaved, localCacheWrite, resolveTarget, invalidateTargets, enqueue, forgetLocalTarget };
}
