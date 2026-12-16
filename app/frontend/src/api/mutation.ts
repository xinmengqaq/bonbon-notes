import type { MetaInput, SaveInput } from "../generated/mygo.ts";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import type { Note } from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";

/** 新建一篇的入参；标题、标签与封面归后端校验，id 由后端生成。 */
export interface CreateInput {
  title: string;
  tags: string[];
  cover?: { data: string };
}

/** 五个写请求；api/index.ts 传桥，测试传假的。 */
export interface MutationRequests {
  save(input: SaveInput): Promise<Outcome<Note>>;
  updateMeta(input: MetaInput): Promise<Outcome<Note>>;
  create(input: CreateInput): Promise<Outcome<Note>>;
  duplicate(id: string): Promise<Outcome<Note>>;
  remove(id: string): Promise<Outcome<unknown>>;
}

export interface Mutations {
  /** 先改副本再发请求；失败把副本改回去，并把失败原样交给调用方。 */
  saveBody(id: string, body: string): Promise<Outcome<Note>>;
  /** 成功用响应的整篇 Note 换副本（标题、路径、mtime 以后端为准）。 */
  updateMeta(input: MetaInput): Promise<Outcome<Note>>;
  /** 成功后把响应里的新笔记插进副本；形状不对按失败处理，不插入。 */
  create(input: CreateInput): Promise<Outcome<Note>>;
  /** 成功后把响应里的副本插进笔记副本；标题带序号、不打开页签由后端与调用方决定。 */
  duplicate(id: string): Promise<Outcome<Note>>;
  /** 和同一篇的保存排队；成功后才从副本里移除，失败不动副本。 */
  remove(id: string): Promise<Outcome<unknown>>;
}

function failure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

/** 响应里的整篇 Note；形状不对返回 null，调用方不能拿它换副本。 */
function noteOf(data: unknown): Note | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const note = data as Partial<Note>;
  if (
    typeof note.id !== "string" ||
    typeof note.path !== "string" ||
    typeof note.body !== "string" ||
    typeof note.mtime !== "number"
  ) {
    return null;
  }
  return note as Note;
}

/**
 * 写操作：先改副本，再发请求，失败改回去。
 * 同一篇的 SaveBody、UpdateMeta 与 Delete 串成一条队：改名改路径，保存带着 mtime，
 * 删除会把文件挪走；交错会让后到的请求写到旧路径上，或让失败回滚盖掉刚改好的标题。
 */
export function createMutations(cache: NoteCache, requests: MutationRequests): Mutations {
  const tails = new Map<string, Promise<unknown>>();

  function enqueue<T>(id: string, task: () => Promise<T>): Promise<T> {
    const previous = tails.get(id);
    // 前面没人排队时当场开始：保存请求仍在调用栈里发出，和排队前一样。
    const next = previous === undefined ? task() : previous.then(task, task);
    tails.set(id, next);
    const clear = () => {
      if (tails.get(id) === next) {
        tails.delete(id);
      }
    };
    next.then(clear, clear);
    return next;
  }

  async function sendSave(id: string, body: string, baseMtime: number): Promise<Outcome<Note>> {
    try {
      return await requests.save({ id, body, baseMtime });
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

  async function sendCreate(input: CreateInput): Promise<Outcome<Note>> {
    try {
      return await requests.create(input);
    } catch {
      return failure();
    }
  }

  async function sendDuplicate(id: string): Promise<Outcome<Note>> {
    try {
      return await requests.duplicate(id);
    } catch {
      return failure();
    }
  }

  async function sendRemove(id: string): Promise<Outcome<unknown>> {
    try {
      return await requests.remove(id);
    } catch {
      return failure();
    }
  }

  /**
   * 用响应里的整篇 Note 换副本；新建与复制时副本里还没有这篇，replace 会按路径插入。
   * 形状不对就按失败处理，别把半截 Note 塞进目录。
   */
  function applyNote(outcome: Outcome<Note>): Outcome<Note> {
    if (!outcome.ok) {
      return outcome;
    }
    const note = noteOf(outcome.data);
    if (note === null) {
      return failure();
    }
    cache.replace(note);
    return outcome;
  }

  return {
    saveBody(id, body) {
      const previous = cache.getById(id);
      if (previous === undefined) {
        // 副本里没有这篇就不猜路径、不发请求；调用方拿到失败，不能当存完了。
        return Promise.resolve(failure());
      }

      cache.replace({ ...previous, body });

      return enqueue(id, async () => {
        // 轮到这次保存时才取 current 与 baseMtime：前面可能刚改过名，路径和 mtime 都换了。
        const current = cache.getById(id);
        if (current === undefined) {
          return failure();
        }
        const outcome = await sendSave(id, body, current.mtime);
        // 这次保存开始后副本又被改过（改名响应、后一次保存的乐观改动）时，回滚不能动它。
        const rollback = current.body === body ? { ...current, body: previous.body } : current;

        if (!outcome.ok) {
          cache.replace(rollback);
          return outcome;
        }
        const saved = noteOf(outcome.data);
        if (saved === null) {
          cache.replace(rollback);
          return failure();
        }
        // 响应里是后端重写过的整篇 Note（含新 mtime）；不换副本，下次保存会被 2004 拦。
        cache.replace(saved);
        return outcome;
      });
    },

    updateMeta(input) {
      return enqueue(input.id, async () => {
        if (cache.getById(input.id) === undefined) {
          return failure();
        }
        return applyNote(await sendMeta(input));
      });
    },

    create(input) {
      return sendCreate(input).then(applyNote);
    },

    duplicate(id) {
      return sendDuplicate(id).then(applyNote);
    },

    remove(id) {
      return enqueue(id, async () => {
        const outcome = await sendRemove(id);
        if (outcome.ok) {
          cache.removeById(id);
        }
        return outcome;
      });
    },
  };
}
