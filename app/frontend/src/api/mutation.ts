import type { MetaInput, NoteRefInput, SaveInput } from "../generated/mygo.ts";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteOf } from "../shared/note.ts";
import { noteKey, parseNoteKey, targetOfNote } from "../shared/target.ts";
import type { Note, NoteTarget } from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";

/** 新建一篇的入参；标题、标签与封面归后端校验，id 由后端生成。 */
export interface CreateInput {
  title: string;
  tags: string[];
  cover?: { data: string };
  body?: string;
}

/** UpdateMeta 要改的字段；目标证据来自捕获的 NoteTarget，绝不向请求塞正文。 */
export interface MetaChange {
  title?: string;
  tags?: string[];
  cover?: { data: string };
}

/** 五个写请求；api/index.ts 传桥，测试传假的。 */
export interface MutationRequests {
  save(input: SaveInput): Promise<Outcome<Note>>;
  updateMeta(input: MetaInput): Promise<Outcome<Note>>;
  create(input: MetaInput): Promise<Outcome<Note>>;
  duplicate(input: NoteRefInput): Promise<Outcome<Note>>;
  remove(input: NoteRefInput): Promise<Outcome<unknown>>;
}

export interface Mutations {
  /**
   * 把之前捕获的目标快照解析到本会话最新一次本地成功写入的版本/路径。
   * 只认本地成功写入且与当前确认副本相符的记录，不跨已重新出现的旧路径或外部推进后的版本。
   */
  resolveTarget(target: NoteTarget): NoteTarget;
  /** 外部事件/重载/放弃后使相应的旧本地映射失效；不传时清空全部。 */
  invalidateTargets(id?: string, paths?: readonly string[]): void;
  /** 先改指定路径的副本再发请求；失败只回滚该目标路径，成功用响应 Note 精确更新副本。 */
  saveBody(target: NoteTarget, body: string): Promise<Outcome<Note>>;
  /** 成功用响应的整篇 Note 精确更新旧目标路径；标题改名时按旧路径迁移到新路径。 */
  updateMeta(target: NoteTarget, change: MetaChange): Promise<Outcome<Note>>;
  /** 成功后把响应里的新笔记按路径插进副本；形状不对按失败处理，不插入。 */
  create(input: CreateInput): Promise<Outcome<Note>>;
  /** 成功后把响应里的副本按路径插进副本；同 id 的其他路径保留。 */
  duplicate(target: NoteTarget): Promise<Outcome<Note>>;
  /** 和同一目标的保存排队；成功后才按目标路径移除，失败不动副本。 */
  remove(target: NoteTarget): Promise<Outcome<unknown>>;
}

function failure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

function conflictFailure<T>(): Outcome<T> {
  return { ok: false, code: 2004, message: messageOf(2004) };
}

/** 根层接进来的草稿协调钩子；没有时行为与旧调用方一致。 */
export interface MutationHooks {
  /** 该目标是否已有未解决的外部/消失冲突：有冲突时不发旧基线保存，也不接受元数据响应推进版本。 */
  hasConflict?(target: NoteTarget): boolean;
  /** 写入成功回包与期间已推进的确认副本、请求目标或请求正文/基线不一致：不应用，交给根层进入 #6 冲突态。 */
  onConflict?(target: NoteTarget, disk: Note | null): void;
  /** 兼容旧调用方：没有 onConflict 时，元数据响应不一致交给它；磁盘侧笔记一定可用。 */
  onMetaConflict?(target: NoteTarget, disk: Note): void;
}

function sameTags(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((tag, index) => tag === b[index]);
}

/** 请求发送时的确认副本与当前确认副本是否仍是同一份快照；用于拦截迟到写回覆盖期间外部事件。 */
function sameNote(current: Note | undefined, sent: Note): boolean {
  if (current === undefined) {
    return false;
  }
  return (
    current.id === sent.id &&
    current.path === sent.path &&
    current.mtime === sent.mtime &&
    current.title === sent.title &&
    current.body === sent.body &&
    (current.cover ?? "") === (sent.cover ?? "") &&
    current.created === sent.created &&
    current.updated === sent.updated &&
    sameTags(current.tags, sent.tags)
  );
}

function validTarget(target: NoteTarget): boolean {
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

/**
 * 写操作：先改副本，再发请求，失败改回去。
 * 同一目标的 SaveBody、UpdateMeta 与 Delete 串成一条队：改名改路径，保存带着版本，
 * 删除会把文件挪走；队列里前一个成功响应确认的同一身份结果会推进后续请求的目标版本与路径，
 * 但绝不按 id 去副本里找第一条匹配。请求发出时捕获会话代际，迟到回包不能写进新会话。
 *
 * 本地成功写入另记一份 (gen,id,path) → 目标映射，供表单、删除确认、菜单动作等旧快照在发请求前
 * 取到最新本地版本；解析前核对映射路径仍是当前确认副本，外部事件/重载/放弃后失效，不向副本猜外部版本。
 */
export function createMutations(
  cache: NoteCache,
  requests: MutationRequests,
  currentGen: () => number = () => 1,
  hooks: MutationHooks = {},
): Mutations {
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

  async function sendSave(input: SaveInput): Promise<Outcome<Note>> {
    try {
      return await requests.save(input);
    } catch {
      return failure();
    }
  }

  async function sendMeta(input: MetaInput): Promise<Outcome<Note>> {
    try {
      return await requests.updateMeta(input);
    } catch {
      return failure();
    }
  }

  async function sendCreate(input: MetaInput): Promise<Outcome<Note>> {
    try {
      return await requests.create(input);
    } catch {
      return failure();
    }
  }

  async function sendDuplicate(input: NoteRefInput): Promise<Outcome<Note>> {
    try {
      return await requests.duplicate(input);
    } catch {
      return failure();
    }
  }

  async function sendRemove(input: NoteRefInput): Promise<Outcome<unknown>> {
    try {
      return await requests.remove(input);
    } catch {
      return failure();
    }
  }

  /** 写入成功回包校验失败时交给根层进入冲突态；旧调用方只提供的 onMetaConflict 仍兼容。 */
  function notifyConflict(target: NoteTarget, disk: Note | null, metaDisk: Note | null): void {
    if (hooks.onConflict !== undefined) {
      hooks.onConflict(target, disk);
      return;
    }
    if (metaDisk !== null) {
      hooks.onMetaConflict?.(target, metaDisk);
    }
  }

  /**
   * 本地成功写入：先记目标映射并推进写队列目标（改名时同步迁路径），再按旧目标路径更新副本。
   * 映射与队列要在副本通知之前就位，监听者同步发起的新操作才看得到最新本地版本。
   */
  function applySaved(
    gen: number,
    active: NoteTarget,
    saved: Note,
    update: (next: NoteTarget) => void,
  ): void {
    const savedTarget = targetOfNote(saved);
    rememberSaved(gen, active, savedTarget);
    update(savedTarget);
    if (saved.path === active.path) {
      const current = cache.get(active.path);
      if (current !== undefined && current.id === active.id) {
        localCacheWrite(() => cache.replace(saved));
      }
    } else {
      localCacheWrite(() => cache.rename(active.path, saved));
    }
  }

  return {
    resolveTarget,
    invalidateTargets,

    saveBody(target, body) {
      const resolved = resolveTarget(target);
      const gen = currentGen();
      if (!validTarget(resolved) || gen <= 0) {
        return Promise.resolve(failure());
      }
      const confirmed = cache.confirmed({ id: resolved.id, path: resolved.path });
      if (confirmed === undefined) {
        // 旧目标已失效：不按 id 猜同 ID 的另一份，也不发写请求。
        return Promise.resolve(failure());
      }
      if (hooks.hasConflict?.(resolved) === true) {
        return Promise.resolve(conflictFailure());
      }
      // 只用捕获目标自己确认过的版本决定是否先显示乐观正文；不向缓存猜外部版本。
      let optimisticToken: number | null = null;
      if (confirmed.mtime === resolved.baseMtime) {
        optimisticToken = localCacheWrite(() =>
          cache.setOptimistic(resolved.path, resolved.id, body),
        );
      }

      return enqueue(resolved, async (current, update) => {
        const active = current();
        const clearOptimistic = (): void => {
          if (optimisticToken !== null) {
            const token = optimisticToken;
            localCacheWrite(() => cache.clearOptimistic(token));
          }
        };
        if (currentGen() !== gen) {
          clearOptimistic();
          return failure();
        }
        if (hooks.hasConflict?.(active) === true) {
          clearOptimistic();
          return conflictFailure();
        }
        const live = cache.confirmed({ id: active.id, path: active.path });
        if (live === undefined) {
          clearOptimistic();
          return failure();
        }
        // 发送前记下确认副本目标快照与版本基线；迟到回包不能覆盖期间已被事件推进的副本。
        const sentSnapshot = live;
        const baselineMatches = sentSnapshot.mtime === active.baseMtime;
        const outcome = await sendSave({
          id: active.id,
          path: active.path,
          body,
          baseMtime: active.baseMtime,
          gen,
        });
        if (currentGen() !== gen) {
          clearOptimistic();
          return failure();
        }
        if (!outcome.ok) {
          clearOptimistic();
          return outcome;
        }
        const saved = noteOf(outcome.data);
        const currentNote = cache.confirmed({ id: active.id, path: active.path });
        const matchesResponse =
          saved !== null &&
          saved.id === active.id &&
          saved.path === active.path &&
          Number.isFinite(saved.mtime) &&
          saved.body === body;
        if (!matchesResponse || !baselineMatches || !sameNote(currentNote, sentSnapshot)) {
          clearOptimistic();
          // 期间目标确认副本已被外部/新写入推进，或成功回包与请求/基线不一致：
          // 保留缓存新版本与草稿线索，不推进本地目标版本，交给根层进入冲突态。
          notifyConflict(active, currentNote ?? null, currentNote ?? null);
          return conflictFailure();
        }
        // 先应用已确认响应，再撤本次乐观正文：界面正文不会闪回旧内容，也只撤这一份。
        applySaved(gen, active, saved, update);
        clearOptimistic();
        return outcome;
      });
    },

    updateMeta(target, change) {
      const resolved = resolveTarget(target);
      const gen = currentGen();
      if (!validTarget(resolved) || gen <= 0) {
        return Promise.resolve(failure());
      }
      // 已有确认冲突时不向任何路径发旧基线的元数据请求；队列执行前还会再核对一次。
      if (hooks.hasConflict?.(resolved) === true) {
        return Promise.resolve(conflictFailure());
      }
      return enqueue(resolved, async (current, update) => {
        const active = current();
        if (currentGen() !== gen) {
          return failure();
        }
        if (hooks.hasConflict?.(active) === true) {
          return conflictFailure();
        }
        const live = cache.confirmed({ id: active.id, path: active.path });
        if (live === undefined) {
          return failure();
        }
        // 发送前记下确认副本快照与正文基线；请求期间外部事件推进了副本时不能拿旧回包覆盖。
        const sentSnapshot = live;
        const baselineBody = sentSnapshot.body;
        const baselineMatches = sentSnapshot.mtime === active.baseMtime;
        const input: MetaInput = {
          id: active.id,
          path: active.path,
          baseMtime: active.baseMtime,
          gen,
          ...(change.title === undefined ? {} : { title: change.title }),
          ...(change.tags === undefined ? {} : { tags: change.tags }),
          ...(change.cover === undefined ? {} : { cover: change.cover }),
        };
        const outcome = await sendMeta(input);
        if (currentGen() !== gen) {
          return failure();
        }
        if (!outcome.ok) {
          return outcome;
        }
        const saved = noteOf(outcome.data);
        if (saved === null) {
          return failure();
        }
        const currentNote = cache.confirmed({ id: active.id, path: active.path });
        const snapshotUnchanged = sameNote(currentNote, sentSnapshot);
        const sameTarget =
          saved.id === active.id &&
          saved.path !== "" &&
          (saved.path === active.path ||
            (change.title !== undefined && cache.get(saved.path) === undefined));
        if (
          !snapshotUnchanged ||
          !baselineMatches ||
          !sameTarget ||
          saved.body !== baselineBody ||
          hooks.hasConflict?.(active) === true
        ) {
          // 响应与请求/确认基线不一致，或期间确认副本已被外部/新写入推进：
          // 不拿旧回包覆盖缓存、不推进目标版本，进入 #6 冲突态。
          const stable = snapshotUnchanged && baselineMatches;
          notifyConflict(
            active,
            stable ? saved : (currentNote ?? null),
            stable ? saved : (currentNote ?? saved),
          );
          return conflictFailure();
        }
        applySaved(gen, active, saved, update);
        return outcome;
      });
    },

    async create(input) {
      const gen = currentGen();
      if (gen <= 0) {
        return failure();
      }
      const meta: MetaInput = {
        id: "",
        title: input.title,
        tags: input.tags,
        path: "",
        baseMtime: 0,
        gen,
        ...(input.cover === undefined ? {} : { cover: input.cover }),
        ...(input.body === undefined ? {} : { body: input.body }),
      };
      const outcome = await sendCreate(meta);
      if (currentGen() !== gen) {
        return failure();
      }
      if (!outcome.ok) {
        return outcome;
      }
      const created = noteOf(outcome.data);
      if (created === null) {
        return failure();
      }
      localCacheWrite(() => cache.add(created));
      return outcome;
    },

    async duplicate(target) {
      const resolved = resolveTarget(target);
      const gen = currentGen();
      if (!validTarget(resolved) || gen <= 0) {
        return failure();
      }
      const outcome = await sendDuplicate({
        id: resolved.id,
        path: resolved.path,
        baseMtime: resolved.baseMtime,
        gen,
      });
      if (currentGen() !== gen) {
        return failure();
      }
      if (!outcome.ok) {
        return outcome;
      }
      const copy = noteOf(outcome.data);
      if (copy === null) {
        return failure();
      }
      localCacheWrite(() => cache.add(copy));
      return outcome;
    },

    remove(target) {
      const resolved = resolveTarget(target);
      const gen = currentGen();
      if (!validTarget(resolved) || gen <= 0) {
        return Promise.resolve(failure());
      }
      return enqueue(resolved, async (current) => {
        const active = current();
        if (currentGen() !== gen) {
          return failure();
        }
        const outcome = await sendRemove({
          id: active.id,
          path: active.path,
          baseMtime: active.baseMtime,
          gen,
        });
        if (currentGen() !== gen) {
          return failure();
        }
        if (outcome.ok) {
          forgetLocalTarget(gen, active);
          localCacheWrite(() => cache.remove(active.path, active.id));
        }
        return outcome;
      });
    },
  };
}
