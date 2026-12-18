import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { noteOf } from "../../shared/note.ts";
import { noteKey, parseNoteKey, targetOfNote } from "../../shared/target.ts";
import type { Note, NoteRef, NoteTarget, SavePhase } from "../../shared/types.ts";

const DEBOUNCE_MS = 1500;

/** 失败后自动重试的间隔；三次用完才弹确认框。 */
const RETRY_DELAYS = [1500, 3000, 6000];

/** 删除前单篇保存最多补存两次：等待期间持续变化就停下，不无限追。 */
const MAX_TARGET_SAVE_PASSES = 2;

/** 保存成功的失败类型区分：外部/消失冲突只能由明确动作解决。 */
export type SaveFailureKind = "io" | "image" | "external" | "missing";

export type SaveFailureAction = "saveAs" | "reload" | "discard";

export interface Timers {
  after(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

const DEFAULT_TIMERS: Timers = {
  after(fn, ms) {
    return globalThis.setTimeout(fn, ms);
  },
  cancel(handle) {
    globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export interface BlockedFailure {
  code: number;
  message: string;
}

export interface AutosaveDeps {
  /** 发 SaveBody；目标路径、版本与库代际都来自发起编辑时捕获的目标和当前会话。 */
  save(target: NoteTarget, body: string): Promise<Outcome<Note>>;
  /** 编辑器里这一刻要落盘的正文；key 是目标身份键；null 表示正文卡在没上传完的图片上。 */
  draftOf(key: string): string | null;
  /** draftOf 为 null 时解释原因；还在上传就回 null，等图片落盘后再 touch。 */
  blockedReasonOf?(key: string): string | null;
  /** 图片阻塞原因与错误码；没有时按 0 处理。 */
  blockedFailureOf?(key: string): BlockedFailure | null;
  /** 上一次确认落盘的正文；用来判断脏不脏（缓存确认副本，不含乐观显示）。 */
  savedOf(key: string): string | undefined;
  /** 弹确认框时告诉用户是哪一篇。 */
  titleOf(key: string): string;
  /** 另存当前草稿为新笔记（一次 Create 带标题/标签/封面/正文）；不提供时另存不可用。 */
  createCopy?(key: string, body: string): Promise<Outcome<Note>>;
  /** 重新读取磁盘最新可信版本；文件不在时 data 为 null。 */
  reloadDisk?(key: string): Promise<Outcome<Note | null>>;
  /** 另存成功后由根层把编辑器草稿与页签迁到新笔记。 */
  migrateSavedAs?(previous: NoteTarget, created: Note): void;
  /** 重载成功后由根层把最新磁盘正文显示到编辑器并释放旧草稿。 */
  applyReloaded?(previous: NoteTarget, note: Note): void;
  /** 明确放弃并成功重载后由根层刷新编辑器/副本；latest 为 null 表示文件已不存在，要清掉草稿与页签。 */
  applyDiscarded?(target: NoteTarget, latest: Note | null): void;
  /** 打开/定位某一篇的草稿（即使页签已关闭）；没有可显示目标时返回 false。 */
  locateDraft?(key: string): boolean;
  timers?: Timers;
}

export interface SaveFailure {
  /** 目标身份键与捕获身份，供重试/定位同 ID 多份中的具体文件。 */
  key: string;
  id: string;
  path: string;
  title: string;
  message: string;
  /** 后端错误码；桥失败等为 0。 */
  code: number;
  kind: SaveFailureKind;
  /** 冲突时最近拿到的磁盘侧笔记；只作线索/处理依据，不覆盖本地草稿。 */
  disk: Note | null;
  /** 关闭提示只代表已看见，仍算未保存。 */
  acknowledged: boolean;
  /** 正在进行的冲突处理动作；null 表示空闲。 */
  pendingAction: SaveFailureAction | null;
  /** 最近一次冲突处理失败的原因；没有时为 null。 */
  actionError: string | null;
}

export interface TargetSaveResult {
  ok: boolean;
  /** 保存确认后最新捕获的目标（含新版本/路径），删除请求应使用它。 */
  target?: NoteTarget;
  code?: number;
  message?: string;
}

/** 关窗确认框的三个回答；后端的关窗握手只认这三个字符串。 */
export type CloseChoice = "retry" | "close" | "cancel";

export interface AutosaveStore {
  /** 用户刚输入过：记下首次变脏时的目标，1.5 秒后保存这一篇。 */
  touch(target: NoteTarget): void;
  /** Ctrl+S：立刻保存，不等防抖；key 是目标身份键。 */
  saveNow(key: string, target?: NoteTarget): void;
  /** 确认框的重试；不传 key 时作用于当前提示。 */
  retry(key?: string): void;
  /** 确认框的取消：收起当前提示，未保存标记留着。 */
  dismiss(key?: string): void;
  /**
   * 删除成功后清掉这一目标的定时器、重试与失败记录。
   * 在途保存不动：删除和它排在同一目标的队列里，会先结束。
   */
  forget(key: string): void;
  /** 明确放弃本地草稿：先重载磁盘最新可信版本；读失败保留草稿/失败并给出 actionError。 */
  discard(key?: string): Promise<boolean>;
  /** 重新显示一条已关闭/未关闭的失败提示。 */
  present(key: string): boolean;
  /** 定位失败记录对应的草稿（页签已关闭时重新打开）；仍算未保存。 */
  locate(key: string): boolean;
  /** 外部改动已经同步进副本（没有草稿冲突时由 app 调用）：把落盘基线与目标快照换成外部版本。 */
  acceptExternal(target: NoteTarget, body: string): void;
  /** 同一目标版本变化（外部只改元数据/本地改名成功）：更新后续保存用的目标快照。 */
  retarget(target: NoteTarget): void;
  /** 同一身份显式改名：状态与捕获目标迁到新路径键，草稿基线保持不变。 */
  rename(previous: NoteRef, next: NoteTarget): void;
  /** 关窗前把没保存的都写一遍；全部成功才回 true，不按弹框是否可见判断。 */
  flush(): Promise<boolean>;
  /** 删除前只处理这一篇：取消该篇防抖、等待在途请求、保存最新草稿并返回确认目标。 */
  flushTarget(key: string): Promise<TargetSaveResult>;
  /**
   * 关窗失败后弹确认框并等用户回答；重复调用时旧的 Promise 按 cancel 收尾。
   * 页面在这里可能要等很久，不设超时。
   */
  askClose(): Promise<CloseChoice>;
  /** 用户点了按钮：交出回答并收起确认框。 */
  answerClose(choice: CloseChoice): void;
  /** 当前是否有待回答的关窗确认框。 */
  closePrompt(): boolean;
  /**
   * 关窗流程是否还在进行：从第一次 askClose 开始，重试后的第二次 flush 期间仍为 true。
   * 保存失败框靠它保持隐藏，不能只看 closePrompt。
   */
  closeInProgress(): boolean;
  phaseOf(key: string): SavePhase;
  /** 当前该弹的失败提示（同一份记录派生）；关闭后指向下一项。 */
  failure(): SaveFailure | null;
  /** 所有未解决的失败记录（含已关闭提示的）；同一份记录的只读视图。 */
  listFailures(): readonly SaveFailure[];
  /** 该目标是否有未解决的外部改动/文件消失冲突。 */
  hasConflict(key: string): boolean;
  /** 元数据或改名响应与确认基线不一致时登记外部冲突；不改基线、不解除旧冲突。 */
  reportConflict(target: NoteTarget, code?: number, disk?: Note | null): void;
  /** 有草稿时外部事件带来的磁盘侧线索；只记录线索，不改变草稿与阶段。 */
  observeExternal(ref: NoteRef, disk: Note | null): void;
  /** 另存冲突草稿为新笔记；成功后把草稿与失败状态迁到新 ID/路径，原文件不动。 */
  saveAs(key?: string): Promise<boolean>;
  /** 确认后重新读取磁盘最新可信版本并放弃本地草稿；失败保留原冲突与草稿。 */
  reload(key?: string): Promise<boolean>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

function sameTarget(a: NoteTarget | undefined, b: NoteTarget): boolean {
  return (
    a !== undefined && a.id === b.id && a.path === b.path && a.baseMtime === b.baseMtime
  );
}

function acceptedTarget(
  saved: Note | null | undefined,
  sent: NoteTarget,
  body: string,
): NoteTarget | null {
  if (saved === null || saved === undefined || typeof saved !== "object") {
    return null;
  }
  if (
    saved.id !== sent.id ||
    saved.path !== sent.path ||
    saved.body !== body ||
    typeof saved.mtime !== "number" ||
    !Number.isFinite(saved.mtime)
  ) {
    return null;
  }
  return { id: saved.id, path: saved.path, baseMtime: saved.mtime };
}

/**
 * 保存策略：停止输入 1.5 秒发一次，失败按 1.5s / 3s / 6s 重试三次。
 * 草稿持有自己的保存基线：已确认正文与目标版本在首次变脏时捕获，只有实际发出的正文成功才推进；
 * 失败只撤本次乐观副本，不回退编辑器中的后续输入。2004/1001 停止用旧基线自动重试并进入冲突态。
 * 每篇失败按目标身份键分别记录；关闭提示只标记已看见，flush 仍按实际未保存项返回。
 */
export function createAutosaveStore(deps: AutosaveDeps): AutosaveStore {
  const timers = deps.timers ?? DEFAULT_TIMERS;
  /** 每篇上一次确认落盘的正文；第一次用到时从缓存确认副本取。 */
  const baseline = new Map<string, string>();
  /** 每个目标当前确认的版本快照；只有合法的本地保存/响应/外部同步才推进。 */
  const targets = new Map<string, NoteTarget>();
  const saving = new Set<string>();
  const failures = new Map<string, SaveFailure>();
  const retries = new Map<string, number>();
  /** 每个键当前待触发的定时器；改名时原对象一起迁移，回调按最新 key 触发并保留剩余间隔。 */
  const scheduled = new Map<string, { key: string; handle: unknown }>();
  const queued = new Set<string>();
  const inflight = new Map<string, Promise<boolean>>();
  /** 正在执行的尝试；forget/rename/dispose/冲突登记会把旧尝试标成失效，迟到回包不能再推进任何状态。 */
  const attempts = new Map<string, { key: string; alive: boolean }>();
  /** 有草稿时外部事件带来但尚未据以推进基线的磁盘侧线索。 */
  const externalClues = new Map<string, Note>();
  /** 外部线索版本：在途保存回包若跨过任何外部事件，不能清掉线索并宣称成功。 */
  const externalClueVersions = new Map<string, number>();
  let clueVersionSeq = 0;
  /** 正在等待回包的冲突处理动作；按动作令牌记录当前键，改名时随失败记录迁移。 */
  const pendingActions = new Map<number, { key: string }>();
  let actionSeq = 0;
  const listeners = new Set<() => void>();
  let failureListSnapshot: readonly SaveFailure[] | null = null;
  /** 待回答的关窗确认框的 resolve；null 表示没有框。 */
  let closeAnswer: ((choice: CloseChoice) => void) | null = null;
  /**
   * 关窗流程进行中：第一次 askClose 置 true，只有 cancel / close / dispose 结束。
   * 重试只收起确认框，流程要延续到后端第二次 flush 的结果出来。
   */
  let closeFlow = false;
  let disposed = false;

  function notify(): void {
    failureListSnapshot = null;
    for (const listener of listeners) {
      listener();
    }
  }

  function settleClose(choice: CloseChoice): void {
    const answer = closeAnswer;
    closeAnswer = null;
    if (choice !== "retry") {
      closeFlow = false;
    }
    if (answer === null) {
      return;
    }
    answer(choice);
    notify();
  }

  function baselineOf(key: string): string {
    const known = baseline.get(key);
    if (known !== undefined) {
      return known;
    }
    const saved = deps.savedOf(key) ?? "";
    baseline.set(key, saved);
    return saved;
  }

  function isDirty(key: string): boolean {
    // 先取基线再比：null 也要让 flush 知道这一篇正等着落盘。
    const saved = baselineOf(key);
    const draft = deps.draftOf(key);
    // 卡在图片上的正文也算脏：图片落盘后还要再存一次。
    return draft === null || draft !== saved;
  }

  function clearTimer(key: string): void {
    const timer = scheduled.get(key);
    if (timer !== undefined) {
      timers.cancel(timer.handle);
      scheduled.delete(key);
    }
  }

  function schedule(key: string, delay: number): void {
    clearTimer(key);
    const timer: { key: string; handle: unknown } = { key, handle: undefined };
    timer.handle = timers.after(() => {
      if (scheduled.get(timer.key) !== timer) {
        return;
      }
      scheduled.delete(timer.key);
      if (!disposed) {
        void attempt(timer.key, "auto");
      }
    }, delay);
    scheduled.set(key, timer);
  }

  function invalidateAttempt(key: string): void {
    const handle = attempts.get(key);
    if (handle !== undefined) {
      handle.alive = false;
      attempts.delete(key);
    }
  }

  function conflictKind(key: string): "external" | "missing" | null {
    const record = failures.get(key);
    if (record === undefined) {
      return null;
    }
    return record.kind === "external" || record.kind === "missing" ? record.kind : null;
  }

  function clearFailureFor(key: string): void {
    failures.delete(key);
    retries.delete(key);
  }

  function beginPendingAction(key: string): number {
    actionSeq += 1;
    pendingActions.set(actionSeq, { key });
    return actionSeq;
  }

  function migratePendingActions(oldKey: string, newKey: string): void {
    for (const entry of pendingActions.values()) {
      if (entry.key === oldKey) {
        entry.key = newKey;
      }
    }
  }

  function dropPendingActions(key: string): void {
    for (const [token, entry] of pendingActions) {
      if (entry.key === key) {
        pendingActions.delete(token);
      }
    }
  }

  function clearKeyState(key: string): void {
    clearTimer(key);
    invalidateAttempt(key);
    queued.delete(key);
    failures.delete(key);
    retries.delete(key);
    saving.delete(key);
    inflight.delete(key);
    baseline.delete(key);
    targets.delete(key);
    externalClues.delete(key);
    externalClueVersions.delete(key);
  }

  function knownTarget(key: string): NoteTarget | undefined {
    const current = targets.get(key);
    if (current !== undefined) {
      return { ...current };
    }
    const fallback = fallbackTarget(failures.get(key));
    if (fallback !== undefined) {
      return fallback;
    }
    const ref = parseNoteKey(key);
    return ref === null ? undefined : { ...ref, baseMtime: 0 };
  }

  function failureFields(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
    disk: Note | null,
  ): Omit<SaveFailure, "key" | "acknowledged"> {
    const previous = failures.get(key);
    const isConflict = kind === "external" || kind === "missing";
    return {
      id: target?.id ?? previous?.id ?? "",
      path: target?.path ?? previous?.path ?? "",
      title: deps.titleOf(key),
      message,
      code,
      kind,
      disk: isConflict ? (disk ?? externalClues.get(key) ?? previous?.disk ?? null) : null,
      pendingAction: previous?.pendingAction ?? null,
      actionError: null,
    };
  }

  function writeFailure(
    key: string,
    fields: Omit<SaveFailure, "key" | "acknowledged">,
    preserveAcknowledged: boolean,
  ): void {
    const previous = failures.get(key);
    failures.set(key, {
      key,
      ...fields,
      acknowledged: preserveAcknowledged && previous !== undefined ? previous.acknowledged : false,
    });
  }

  function handleAutoFailure(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
  ): void {
    const previous = failures.get(key);
    if (previous !== undefined) {
      // 手动重试期间保留同一条记录，只更新原因与错误码，不重复排队。
      const fields = failureFields(key, target, code, message, kind, previous.disk);
      writeFailure(key, { ...fields, disk: previous.disk }, true);
    }
    const used = retries.get(key) ?? 0;
    if (used < RETRY_DELAYS.length) {
      retries.set(key, used + 1);
      schedule(key, RETRY_DELAYS[used]!);
      return;
    }
    if (previous === undefined) {
      writeFailure(key, failureFields(key, target, code, message, kind, null), false);
    }
  }

  function recordAttemptFailure(
    key: string,
    target: NoteTarget | undefined,
    code: number,
    message: string,
    kind: SaveFailureKind,
  ): void {
    if (kind === "external" || kind === "missing") {
      clearTimer(key);
      queued.delete(key);
    }
    writeFailure(key, failureFields(key, target, code, message, kind, null), false);
  }

  function attempt(key: string, mode: "auto" | "flush"): Promise<boolean> {
    const running = inflight.get(key);
    if (running !== undefined) {
      if (mode === "auto") {
        queued.add(key);
        return running;
      }
      return running.then((ok) => {
        if (!ok) {
          return false;
        }
        return isDirty(key) ? attempt(key, "flush") : true;
      });
    }

    if (conflictKind(key) !== null) {
      return Promise.resolve(false);
    }

    const body = deps.draftOf(key);
    if (body === null) {
      const blocked = deps.blockedFailureOf?.(key) ?? null;
      const reason = blocked?.message ?? deps.blockedReasonOf?.(key) ?? null;
      if (reason === null) {
        // 图片还在上传：不排队、不标 saving，等 app 在上传完成后 touch。
        return Promise.resolve(false);
      }
      const code = blocked?.code ?? 0;
      const target = targets.get(key) ?? fallbackTarget(failures.get(key));
      if (mode === "auto") {
        handleAutoFailure(key, target, code, reason, "image");
        notify();
      } else {
        recordAttemptFailure(key, target, code, reason, "image");
        notify();
      }
      return Promise.resolve(false);
    }
    if (body === baselineOf(key)) {
      if (failures.has(key)) {
        clearFailureFor(key);
        notify();
      }
      return Promise.resolve(true);
    }
    const target = targets.get(key);
    if (target === undefined) {
      if (conflictKind(key) !== null) {
        return Promise.resolve(false);
      }
      const message = messageOf(undefined);
      if (mode === "auto") {
        handleAutoFailure(key, undefined, 0, message, "io");
      } else {
        recordAttemptFailure(key, undefined, 0, message, "io");
      }
      notify();
      return Promise.resolve(false);
    }

    saving.add(key);
    notify();
    const handle = { key, alive: true };
    attempts.set(key, handle);
    const sentTarget: NoteTarget = { ...target };
    const sentBaseline = baselineOf(key);
    const sentClueVersion = externalClueVersions.get(key) ?? 0;
    const promise = (async () => {
      let outcome: Outcome<Note>;
      try {
        outcome = await deps.save(target, body);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }

      // 尝试已失效（forget/rename/dispose/冲突登记或同键已被新尝试取代）：迟到回包不推进任何状态、不通知。
      if (!handle.alive || disposed || attempts.get(key) !== handle) {
        return false;
      }
      attempts.delete(key);
      saving.delete(key);
      inflight.delete(key);

      if (outcome.ok) {
        const nextTarget = acceptedTarget(outcome.data, sentTarget, body);
        const stale =
          nextTarget === null ||
          baseline.get(key) !== sentBaseline ||
          !sameTarget(targets.get(key), sentTarget) ||
          (externalClueVersions.get(key) ?? 0) !== sentClueVersion;
        if (stale) {
          // 请求期间确认副本被外部事件/新写入推进，或回包与请求/基线不一致：
          // 不推进基线/目标、不清掉外部线索，保留当前缓存结果并转入冲突态。
          recordAttemptFailure(key, sentTarget, 2004, messageOf(2004), "external");
          notify();
          return false;
        }
        baseline.set(key, body);
        clearFailureFor(key);
        externalClues.delete(key);
        externalClueVersions.delete(key);
        // 保存成功的同一目标版本推进基线，下一次保存仍用捕获的路径与最新版本。
        targets.set(key, nextTarget);
        if (deps.draftOf(key) !== body && mode === "auto") {
          schedule(key, DEBOUNCE_MS);
        }
      } else {
        const code = typeof outcome.code === "number" ? outcome.code : 0;
        const kind = code === 2004 ? "external" : code === 1001 ? "missing" : "io";
        if (kind === "external" || kind === "missing") {
          recordAttemptFailure(key, target, code, outcome.message, kind);
        } else if (mode === "auto") {
          handleAutoFailure(key, target, code, outcome.message, "io");
        } else {
          // 关窗这一刻失败不再排重试：窗口留不留由后端决定，页面只回答没存完。
          recordAttemptFailure(key, target, code, outcome.message, "io");
        }
      }

      notify();
      if (queued.delete(key) && !disposed) {
        clearTimer(key);
        void attempt(key, "auto");
      }
      return outcome.ok;
    })();

    inflight.set(key, promise);
    return promise;
  }

  function fallbackTarget(record: SaveFailure | undefined): NoteTarget | undefined {
    return record === undefined || record.id === "" || record.path === ""
      ? undefined
      : { id: record.id, path: record.path, baseMtime: 0 };
  }

  function currentFailure(): SaveFailure | null {
    for (const record of failures.values()) {
      if (!record.acknowledged) {
        return record;
      }
    }
    return null;
  }

  return {
    touch(target) {
      if (disposed) {
        return;
      }
      const key = noteKey(target);
      const record = failures.get(key);
      if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
        // 冲突未解决：保留本地输入与冲突，不改基线版本，也不自动用旧基线重试。
        notify();
        return;
      }
      if (!targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      clearFailureFor(key);
      if (!isDirty(key)) {
        notify();
        return;
      }
      schedule(key, DEBOUNCE_MS);
      notify();
    },

    saveNow(key, target) {
      if (disposed) {
        return;
      }
      const record = failures.get(key);
      if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
        // 未选择处理前不允许覆盖外部文件。
        notify();
        return;
      }
      if (target !== undefined && !targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      retries.delete(key);
      const draft = deps.draftOf(key);
      if (draft !== null && draft === baselineOf(key)) {
        clearFailureFor(key);
        notify();
        return;
      }
      if (inflight.has(key)) {
        queued.add(key);
      } else {
        void attempt(key, "auto");
      }
      notify();
    },

    retry(key) {
      if (disposed) {
        return;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return;
      }
      const record = failures.get(targetKey);
      if (record === undefined) {
        return;
      }
      if (
        record.kind === "external" ||
        record.kind === "missing" ||
        record.pendingAction !== null
      ) {
        // 冲突只能通过另存/重载/明确放弃处理；未选择前不用旧基线重试。
        return;
      }
      clearTimer(targetKey);
      retries.delete(targetKey);
      const draft = deps.draftOf(targetKey);
      if (draft !== null && draft === baselineOf(targetKey)) {
        clearFailureFor(targetKey);
        notify();
        return;
      }
      if (inflight.has(targetKey)) {
        queued.add(targetKey);
      } else {
        void attempt(targetKey, "auto");
      }
      notify();
    },

    dismiss(key) {
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return;
      }
      const record = failures.get(targetKey);
      if (record === undefined || record.acknowledged || record.pendingAction !== null) {
        return;
      }
      failures.set(targetKey, { ...record, acknowledged: true });
      notify();
    },

    present(key) {
      const record = failures.get(key);
      if (record === undefined) {
        return false;
      }
      const rest = [...failures.entries()].filter(([entryKey]) => entryKey !== key);
      failures.clear();
      failures.set(key, { ...record, acknowledged: false });
      for (const [entryKey, entry] of rest) {
        failures.set(entryKey, entry);
      }
      notify();
      return true;
    },

    locate(key) {
      if (!failures.has(key) && !baseline.has(key) && !targets.has(key)) {
        return false;
      }
      return deps.locateDraft?.(key) ?? false;
    },

    forget(key) {
      clearKeyState(key);
      dropPendingActions(key);
      notify();
    },

    async discard(key) {
      if (disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (record !== undefined && record.pendingAction !== null) {
        return false;
      }
      const tracked =
        baseline.has(targetKey) ||
        targets.has(targetKey) ||
        failures.has(targetKey) ||
        saving.has(targetKey) ||
        inflight.has(targetKey) ||
        scheduled.has(targetKey);
      if (!tracked) {
        return false;
      }
      const token = beginPendingAction(targetKey);
      if (record !== undefined) {
        failures.set(targetKey, { ...record, pendingAction: "discard", actionError: null });
        notify();
      }
      try {
        let outcome: Outcome<Note | null>;
        if (deps.reloadDisk === undefined) {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
        } else {
          try {
            outcome = await deps.reloadDisk(targetKey);
          } catch {
            outcome = { ok: false, code: 0, message: messageOf(undefined) };
          }
        }
        if (disposed) {
          return false;
        }
        const activeKey = pendingActions.get(token)?.key;
        if (activeKey === undefined) {
          return false;
        }
        const currentRecord = failures.get(activeKey);
        if (!outcome.ok) {
          // 读取失败不能静默清草稿/失败；保留冲突并在弹框显示 actionError。
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: outcome.message,
            });
            notify();
          }
          return false;
        }
        if (outcome.data === null) {
          // 文件已不存在：清掉副本/草稿/页签，不能从旧确认副本回填旧正文。
          const previousTarget = knownTarget(activeKey);
          if (previousTarget === undefined) {
            return false;
          }
          clearKeyState(activeKey);
          deps.applyDiscarded?.(previousTarget, null);
          notify();
          return true;
        }
        const latest = noteOf(outcome.data);
        const identity = currentRecord?.id ?? record?.id ?? "";
        if (latest === null || latest.path === "" || (identity !== "" && latest.id !== identity)) {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: messageOf(undefined),
            });
            notify();
          }
          return false;
        }
        const previousTarget = knownTarget(activeKey) ?? {
          id: latest.id,
          path: latest.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(latest);
        if (newKey !== activeKey) {
          clearKeyState(newKey);
        }
        baseline.set(newKey, latest.body);
        targets.set(newKey, targetOfNote(latest));
        deps.applyDiscarded?.(previousTarget, latest);
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },

    acceptExternal(target, body) {
      if (disposed) {
        return;
      }
      const key = noteKey(target);
      clearTimer(key);
      queued.delete(key);
      clearFailureFor(key);
      externalClues.delete(key);
      externalClueVersions.delete(key);
      baseline.set(key, body);
      targets.set(key, { ...target });
      notify();
    },

    retarget(target) {
      if (disposed) {
        return;
      }
      const key = noteKey(target);
      if (conflictKind(key) !== null) {
        // 冲突不会因为元数据响应解除，也不推进旧基线版本。
        return;
      }
      targets.set(key, { ...target });
      const record = failures.get(key);
      if (record !== undefined && (record.id !== target.id || record.path !== target.path)) {
        failures.set(key, {
          ...record,
          id: target.id,
          path: target.path,
          title: deps.titleOf(key),
        });
        notify();
      }
    },

    rename(previous, next) {
      if (disposed) {
        return;
      }
      const oldKey = noteKey(previous);
      const newKey = noteKey(next);
      if (oldKey === newKey) {
        if (conflictKind(newKey) === null) {
          targets.set(newKey, { ...next });
        }
        return;
      }
      let moved = false;
      const oldTimer = scheduled.get(oldKey);
      const newTimer = scheduled.get(newKey);
      const hadQueued = queued.delete(oldKey);
      const wasSaving = saving.has(oldKey) || inflight.has(oldKey) || attempts.has(oldKey);
      if (oldTimer !== undefined) {
        scheduled.delete(oldKey);
        moved = true;
      }
      // 旧键上的在途尝试立即失效；迟到回包不得写回旧键或覆盖新键。
      invalidateAttempt(oldKey);
      if (inflight.delete(oldKey)) {
        moved = true;
      }
      if (saving.delete(oldKey)) {
        moved = true;
      }
      if (hadQueued) {
        moved = true;
      }
      if (baseline.has(oldKey)) {
        baseline.set(newKey, baseline.get(oldKey)!);
        baseline.delete(oldKey);
        moved = true;
      }
      const oldFailure = failures.get(oldKey);
      if (oldFailure !== undefined) {
        failures.delete(oldKey);
        failures.set(newKey, {
          ...oldFailure,
          key: newKey,
          id: next.id,
          path: next.path,
          title: deps.titleOf(newKey),
        });
        moved = true;
      }
      // 等待回包的冲突处理动作随失败记录一起迁移到新键，异步续体按当前键收尾。
      migratePendingActions(oldKey, newKey);
      if (retries.has(oldKey)) {
        retries.set(newKey, retries.get(oldKey)!);
        retries.delete(oldKey);
        moved = true;
      }
      const oldClue = externalClues.get(oldKey);
      if (oldClue !== undefined) {
        externalClues.set(newKey, oldClue);
        externalClues.delete(oldKey);
      }
      if (externalClueVersions.has(oldKey)) {
        externalClueVersions.set(newKey, externalClueVersions.get(oldKey)!);
        externalClueVersions.delete(oldKey);
      }
      if (targets.has(oldKey)) {
        targets.delete(oldKey);
        moved = true;
      }
      if (conflictKind(newKey) === null || targets.get(newKey) === undefined) {
        targets.set(newKey, { ...next });
      }
      // 保留旧键待触发定时器（防抖或重试）的原剩余间隔；仍脏才继续按原节奏触发，否则撤掉。
      if (oldTimer !== undefined) {
        if (isDirty(newKey)) {
          if (newTimer !== undefined) {
            timers.cancel(newTimer.handle);
            scheduled.delete(newKey);
          }
          oldTimer.key = newKey;
          scheduled.set(newKey, oldTimer);
        } else {
          timers.cancel(oldTimer.handle);
        }
        moved = true;
      }
      if (wasSaving) {
        moved = true;
      }
      if (hadQueued && !disposed) {
        if (isDirty(newKey) && !failures.has(newKey)) {
          clearTimer(newKey);
          void attempt(newKey, "auto");
        }
      } else if (
        wasSaving &&
        oldTimer === undefined &&
        !scheduled.has(newKey) &&
        !failures.has(newKey) &&
        isDirty(newKey)
      ) {
        schedule(newKey, DEBOUNCE_MS);
      }
      if (moved) {
        notify();
      }
    },

    async flush() {
      const keys = new Set<string>([
        ...baseline.keys(),
        ...targets.keys(),
        ...saving,
        ...inflight.keys(),
        ...failures.keys(),
      ]);
      let all = true;

      for (const key of keys) {
        clearTimer(key);
        queued.delete(key);
        if (conflictKind(key) !== null) {
          all = false;
          continue;
        }
        let ok = await attempt(key, "flush");
        clearTimer(key);
        if (ok && isDirty(key)) {
          ok = await attempt(key, "flush");
          clearTimer(key);
        }
        if (!ok) {
          all = false;
        }
      }

      return all;
    },

    async flushTarget(key) {
      if (disposed) {
        return { ok: false, code: 0, message: messageOf(undefined) };
      }
      const tracked =
        baseline.has(key) ||
        targets.has(key) ||
        saving.has(key) ||
        inflight.has(key) ||
        failures.has(key) ||
        attempts.has(key) ||
        scheduled.has(key) ||
        queued.has(key);
      if (!tracked) {
        return { ok: true };
      }
      const hadTarget = targets.has(key);
      clearTimer(key);
      queued.delete(key);
      let passes = 0;
      for (;;) {
        const record = failures.get(key);
        if (record !== undefined && (record.kind === "external" || record.kind === "missing")) {
          return { ok: false, code: record.code, message: record.message };
        }
        const draft = deps.draftOf(key);
        if (draft === null) {
          const blocked = deps.blockedFailureOf?.(key) ?? null;
          const reason = blocked?.message ?? deps.blockedReasonOf?.(key) ?? null;
          return {
            ok: false,
            code: blocked?.code ?? 0,
            message: reason ?? messageOf(undefined),
          };
        }
        if (!isDirty(key)) {
          if (failures.has(key)) {
            clearFailureFor(key);
            notify();
          }
          const target = targets.get(key);
          if (target === undefined) {
            if (hadTarget) {
              // 等待期间被改名/替换/忘记，不能再确认删除目标。
              return { ok: false, code: 0, message: messageOf(undefined) };
            }
            // 只是读取阶段初始化过基线、从没捕获过保存目标：由调用方用原目标继续。
            clearTimer(key);
            return { ok: true };
          }
          clearTimer(key);
          return { ok: true, target: { ...target } };
        }
        if (passes >= MAX_TARGET_SAVE_PASSES) {
          return { ok: false, code: 0, message: messageOf(undefined) };
        }
        passes += 1;
        const ok = await attempt(key, "flush");
        if (!ok) {
          const failure = failures.get(key);
          return {
            ok: false,
            code: failure?.code ?? 0,
            message: failure?.message ?? messageOf(undefined),
          };
        }
        if (!targets.has(key)) {
          return { ok: false, code: 0, message: messageOf(undefined) };
        }
      }
    },

    askClose() {
      if (disposed) {
        // 没有页面可画框时给后端一个确定回答，别让关窗握手永远悬着。
        return Promise.resolve<CloseChoice>("cancel");
      }
      closeFlow = true;
      if (closeAnswer !== null) {
        closeAnswer("cancel");
        closeAnswer = null;
      }
      return new Promise<CloseChoice>((resolve) => {
        closeAnswer = resolve;
        notify();
      });
    },

    answerClose(choice) {
      settleClose(choice);
    },

    closePrompt() {
      return closeAnswer !== null;
    },

    closeInProgress() {
      return closeFlow;
    },

    phaseOf(key) {
      if (saving.has(key)) {
        return "saving";
      }
      if (failures.has(key)) {
        return "failed";
      }
      return isDirty(key) ? "dirty" : "saved";
    },

    failure() {
      return currentFailure();
    },

    listFailures() {
      if (failureListSnapshot === null) {
        failureListSnapshot = [...failures.values()];
      }
      return failureListSnapshot;
    },

    hasConflict(key) {
      return conflictKind(key) !== null;
    },

    reportConflict(target, code = 2004, disk = null) {
      if (disposed) {
        return;
      }
      const key = noteKey(target);
      const previous = failures.get(key);
      if (!baseline.has(key)) {
        baselineOf(key);
      }
      if (!targets.has(key)) {
        targets.set(key, { ...target });
      }
      clearTimer(key);
      queued.delete(key);
      invalidateAttempt(key);
      saving.delete(key);
      inflight.delete(key);
      const kind = code === 1001 ? "missing" : "external";
      const nextDisk = disk ?? externalClues.get(key) ?? previous?.disk ?? null;
      const preserveAck =
        previous !== undefined &&
        ((previous.kind === "external" && kind === "external") ||
          (previous.kind === "missing" && kind === "missing"));
      writeFailure(
        key,
        {
          id: target.id,
          path: target.path,
          title: deps.titleOf(key),
          message: messageOf(code),
          code,
          kind,
          disk: nextDisk,
          pendingAction: previous?.pendingAction ?? null,
          actionError: null,
        },
        preserveAck,
      );
      notify();
    },

    observeExternal(ref, disk) {
      if (disposed) {
        return;
      }
      const key = noteKey(ref);
      externalClueVersions.set(key, (clueVersionSeq += 1));
      if (disk === null) {
        return;
      }
      externalClues.set(key, disk);
      const record = failures.get(key);
      if (
        record !== undefined &&
        (record.kind === "external" || record.kind === "missing") &&
        record.disk !== disk
      ) {
        failures.set(key, { ...record, disk });
        notify();
      }
    },

    async saveAs(key) {
      if (disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (
        record === undefined ||
        (record.kind !== "external" && record.kind !== "missing") ||
        record.pendingAction !== null
      ) {
        return false;
      }
      const body = deps.draftOf(targetKey);
      if (body === null) {
        const blocked = deps.blockedFailureOf?.(targetKey) ?? null;
        const reason = blocked?.message ?? deps.blockedReasonOf?.(targetKey) ?? null;
        failures.set(targetKey, {
          ...record,
          actionError: reason ?? "还有图片没上传完，稍后再试",
        });
        notify();
        return false;
      }
      if (deps.createCopy === undefined) {
        failures.set(targetKey, { ...record, actionError: messageOf(undefined) });
        notify();
        return false;
      }
      const token = beginPendingAction(targetKey);
      failures.set(targetKey, { ...record, pendingAction: "saveAs", actionError: null });
      notify();
      try {
        let outcome: Outcome<Note>;
        try {
          outcome = await deps.createCopy(targetKey, body);
        } catch {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
        }
        if (disposed) {
          return false;
        }
        const activeKey = pendingActions.get(token)?.key;
        if (activeKey === undefined) {
          return false;
        }
        const currentRecord = failures.get(activeKey);
        const created = outcome.ok ? noteOf(outcome.data) : null;
        if (!outcome.ok || created === null || created.id === "" || created.path === "") {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: outcome.ok ? messageOf(undefined) : outcome.message,
            });
            notify();
          }
          return false;
        }
        const previousTarget = knownTarget(activeKey) ?? {
          id: currentRecord?.id ?? record.id,
          path: currentRecord?.path ?? record.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(created);
        clearKeyState(newKey);
        baseline.set(newKey, body);
        targets.set(newKey, targetOfNote(created));
        deps.migrateSavedAs?.(previousTarget, created);
        if (isDirty(newKey)) {
          // 另存请求期间又有输入：新笔记继续保存最新草稿，不把新输入丢掉。
          schedule(newKey, DEBOUNCE_MS);
        }
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },

    async reload(key) {
      if (disposed) {
        return false;
      }
      const targetKey = key ?? currentFailure()?.key;
      if (targetKey === undefined) {
        return false;
      }
      const record = failures.get(targetKey);
      if (record === undefined || record.kind !== "external" || record.pendingAction !== null) {
        return false;
      }
      if (deps.reloadDisk === undefined) {
        failures.set(targetKey, { ...record, actionError: messageOf(undefined) });
        notify();
        return false;
      }
      const token = beginPendingAction(targetKey);
      failures.set(targetKey, { ...record, pendingAction: "reload", actionError: null });
      notify();
      try {
        let outcome: Outcome<Note | null>;
        try {
          outcome = await deps.reloadDisk(targetKey);
        } catch {
          outcome = { ok: false, code: 0, message: messageOf(undefined) };
        }
        if (disposed) {
          return false;
        }
        const activeKey = pendingActions.get(token)?.key;
        if (activeKey === undefined) {
          return false;
        }
        const currentRecord = failures.get(activeKey);
        if (!outcome.ok) {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: outcome.message,
            });
            notify();
          }
          return false;
        }
        const latest = outcome.data;
        const latestNote = latest === null ? null : noteOf(latest);
        if (latest === null) {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              kind: "missing",
              code: 1001,
              message: messageOf(1001),
              disk: null,
              pendingAction: null,
              actionError: null,
            });
            notify();
          }
          return false;
        }
        const identity = currentRecord?.id ?? record.id;
        if (latestNote === null || latestNote.id !== identity || latestNote.path === "") {
          if (currentRecord !== undefined) {
            failures.set(activeKey, {
              ...currentRecord,
              pendingAction: null,
              actionError: messageOf(undefined),
            });
            notify();
          }
          return false;
        }
        const previousTarget = knownTarget(activeKey) ?? {
          id: record.id,
          path: record.path,
          baseMtime: 0,
        };
        clearKeyState(activeKey);
        const newKey = noteKey(latestNote);
        if (newKey !== activeKey) {
          clearKeyState(newKey);
        }
        baseline.set(newKey, latestNote.body);
        targets.set(newKey, targetOfNote(latestNote));
        deps.applyReloaded?.(previousTarget, latestNote);
        notify();
        return true;
      } finally {
        pendingActions.delete(token);
      }
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    dispose() {
      disposed = true;
      closeFlow = false;
      settleClose("cancel");
      for (const handle of attempts.values()) {
        handle.alive = false;
      }
      attempts.clear();
      queued.clear();
      saving.clear();
      inflight.clear();
      pendingActions.clear();
      for (const timer of scheduled.values()) {
        timers.cancel(timer.handle);
      }
      scheduled.clear();
    },
  };
}
