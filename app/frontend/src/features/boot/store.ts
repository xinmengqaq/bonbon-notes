import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { BootState, RootInfo } from "../../shared/types.ts";

/** 启动时从 BootState 带来的待恢复列表及重试状态；pendingKnown=false 表示配置读失败/未知，不是可信空列表。 */
export interface PendingView {
  pending: string[];
  pendingKnown: boolean;
  /** 正在重试的路径；同一路径在途时不会重复发请求。 */
  retrying: string[];
}

/** 启动状态机：一步一步走到进库，或者停在首启 / 失败页。 */
export type BootView =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | ({ status: "picking" } & PendingView)
  | ({ status: "ready"; root: string; gen: number; recovered?: boolean } & PendingView);

type PendingBootView =
  | Extract<BootView, { status: "picking" }>
  | Extract<BootView, { status: "ready" }>;

/** 一次性失败统一交给根层决定载体（2008 阻塞确认框，其余 Toast）。 */
export type ReportFailure = (title: string, failure: { code: number; message: string }) => void;

/** 启动要问后端的事情；测试传假函数，不碰桥。 */
export interface BootDeps {
  bootState(): Promise<Outcome<BootState>>;
  pickRoot(): Promise<Outcome<RootInfo | null>>;
  /** 只重试后端已登记的待恢复库根；不切换当前库。 */
  retryPendingRoot(path: string): Promise<Outcome<unknown>>;
  reportFailure: ReportFailure;
}

export interface BootStore {
  get(): BootView;
  load(): Promise<void>;
  pick(): Promise<void>;
  retry(): Promise<void>;
  /** 重新同步待恢复列表；只更新 pending/pendingKnown，不改变当前库根、代际或页面状态。 */
  refreshPending(): Promise<void>;
  /** 重试一个已登记的待恢复库根；同一路径在途时复用进行中的请求。 */
  retryPending(path: string): Promise<void>;
  /** 项目切换器换根成功后同步新库根与代际；recovered 走同一个一次性提示。 */
  setRoot(root: string, gen: number, recovered?: boolean): void;
  /** 解除绑定成功后回首启选夹页。 */
  clearRoot(): void;
  /** 一次性消费恢复信号：第一次返回 true 后清零，重复渲染或读状态不会再提示。 */
  takeRecovered(): boolean;
  subscribe(listener: () => void): () => void;
}

const LOAD_TITLE = "没能读取启动状态";
const PICK_TITLE = "没能打开项目";
const REFRESH_TITLE = "没能刷新待恢复列表";
const RETRY_TITLE = "没能恢复这个库根";
const PENDING_TITLE = "待恢复的库根";

function emptyPending(): PendingView {
  return { pending: [], pendingKnown: false, retrying: [] };
}

function clonePending(pending: PendingView): PendingView {
  return {
    pending: [...pending.pending],
    pendingKnown: pending.pendingKnown,
    retrying: [...pending.retrying],
  };
}

function readyView(
  root: string,
  gen: number,
  recovered: boolean,
  pending: PendingView,
): BootView {
  const fields = clonePending(pending);
  return recovered
    ? { status: "ready", root, gen, recovered: true, ...fields }
    : { status: "ready", root, gen, ...fields };
}

function viewWithPending(view: PendingBootView, pending: PendingView): BootView {
  if (view.status === "ready") {
    return readyView(view.root, view.gen, view.recovered === true, pending);
  }
  return { status: "picking", ...clonePending(pending) };
}

function fromBoot(state: BootState, pending: PendingView): BootView {
  if (state.root !== null) {
    return readyView(state.root, state.gen, state.recovered === true, pending);
  }
  return { status: "picking", ...clonePending(pending) };
}

function normalizedFailure<T extends { code: number; message: string }>(failure: T): T {
  return failure.message === ""
    ? { ...failure, code: 0, message: messageOf(undefined) }
    : failure;
}

export function createBootStore(deps: BootDeps): BootStore {
  let view: BootView = { status: "loading" };
  let pending: PendingView = emptyPending();
  /** 每次 load/pick/换根/解绑都会递增；重试与刷新只接受期间未被更新的状态。 */
  let interferenceSeq = 0;
  /** 库根状态版本；旧 load/pick 结果不能覆盖更新的根或代际。 */
  let rootVersion = 0;
  let pickInFlight = false;
  let fetchSeq = 0;
  let appliedFetch = 0;
  /** 当前待恢复阻塞状态是否已通过 2008 提示过，避免后台刷新重复弹框。 */
  let blockedPendingReported = false;
  const retryCalls = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();

  function set(next: BootView): void {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  }

  /**
   * 无活动库且列表未知/仍有待恢复项、或列表未知时，按 2008 停下提示一次；
   * 该状态持续期间不因后台刷新重复弹框，解除后允许下次再次提示。
   */
  function syncBlockedPending(): void {
    if (view.status !== "picking" && view.status !== "ready") {
      return;
    }
    const blocked =
      !view.pendingKnown || (view.status === "picking" && view.pending.length > 0);
    if (blocked === blockedPendingReported) {
      return;
    }
    blockedPendingReported = blocked;
    if (blocked) {
      deps.reportFailure(PENDING_TITLE, { code: 2008, message: messageOf(2008) });
    }
  }

  function publishPending(next: PendingView): void {
    pending = clonePending(next);
    if (view.status === "picking" || view.status === "ready") {
      set(viewWithPending(view, pending));
    }
  }

  function pickingView(): BootView {
    return { status: "picking", ...clonePending(pending) };
  }

  function pendingFromLoad(state: BootState): PendingView {
    const list = [...(state.pending ?? [])];
    const known = state.pendingKnown === true;
    const retrying = [...pending.retrying];
    if (!known) {
      // 未知列表不能当可信空列表，保留上次可信路径与在途重试。
      return { pending: [...pending.pending], pendingKnown: false, retrying };
    }
    const listed = new Set(list);
    return {
      pending: list,
      pendingKnown: true,
      retrying: retrying.filter((path) => listed.has(path)),
    };
  }

  function pendingFromRefresh(state: BootState, dropPath: string | null): PendingView {
    const retrying = pending.retrying.filter((path) => dropPath === null || path !== dropPath);
    if (state.pendingKnown !== true) {
      // 配置读不到时保留上次可信清单，只标记未知，不能把已有待恢复项清空。
      return { pending: [...pending.pending], pendingKnown: false, retrying };
    }
    const list = [...(state.pending ?? [])];
    const listed = new Set(list);
    return {
      pending: list,
      pendingKnown: true,
      retrying: retrying.filter((path) => listed.has(path)),
    };
  }

  async function load(): Promise<void> {
    const observedRoot = rootVersion;
    interferenceSeq += 1;
    const request = ++fetchSeq;
    let outcome: Outcome<BootState>;
    try {
      outcome = await deps.bootState();
    } catch {
      outcome = { ok: false, code: 0, message: messageOf(undefined) };
    }
    if (observedRoot !== rootVersion || pickInFlight) {
      return;
    }
    if (outcome.ok) {
      if (request <= appliedFetch) {
        return;
      }
      appliedFetch = request;
      const next = pendingFromLoad(outcome.data);
      pending = next;
      set(fromBoot(outcome.data, next));
      syncBlockedPending();
      return;
    }
    // 已有可信视图时保留待恢复清单与当前界面，不能当作空列表或整页失败。
    if (view.status === "picking" || view.status === "ready") {
      if (request <= appliedFetch) {
        return;
      }
      appliedFetch = request;
      deps.reportFailure(LOAD_TITLE, normalizedFailure(outcome));
      return;
    }
    set({ status: "failed", message: outcome.message });
  }

  async function refreshPending(): Promise<void> {
    const interference = interferenceSeq;
    const request = ++fetchSeq;
    let outcome: Outcome<BootState>;
    try {
      outcome = await deps.bootState();
    } catch {
      outcome = { ok: false, code: 0, message: messageOf(undefined) };
    }
    if (
      (view.status !== "picking" && view.status !== "ready") ||
      interferenceSeq !== interference ||
      pickInFlight
    ) {
      return;
    }
    if (outcome.ok) {
      if (request <= appliedFetch) {
        return;
      }
      appliedFetch = request;
      const next = pendingFromRefresh(outcome.data, null);
      pending = next;
      set(viewWithPending(view, next));
      syncBlockedPending();
      return;
    }
    if (request <= appliedFetch) {
      return;
    }
    appliedFetch = request;
    deps.reportFailure(REFRESH_TITLE, normalizedFailure(outcome));
  }

  function canRetry(path: string): boolean {
    return (
      (view.status === "picking" || view.status === "ready") &&
      view.pendingKnown === true &&
      view.pending.includes(path)
    );
  }

  async function runRetry(path: string): Promise<void> {
    const interference = interferenceSeq;
    const retrying = pending.retrying.includes(path)
      ? [...pending.retrying]
      : [...pending.retrying, path];
    publishPending({ ...clonePending(pending), retrying });

    let retryOutcome: Outcome<unknown>;
    try {
      retryOutcome = await deps.retryPendingRoot(path);
    } catch {
      retryOutcome = { ok: false, code: 0, message: messageOf(undefined) };
    }

    // 无论重试结果如何都以重新取得的 BootState 为准，不在前端按结果自行移除。
    const request = ++fetchSeq;
    let stateOutcome: Outcome<BootState>;
    try {
      stateOutcome = await deps.bootState();
    } catch {
      stateOutcome = { ok: false, code: 0, message: messageOf(undefined) };
    }

    const current = interferenceSeq === interference && !pickInFlight;
    let next: PendingView;
    let reportRefreshFailure = false;
    if (stateOutcome.ok && current && request > appliedFetch) {
      appliedFetch = request;
      next = pendingFromRefresh(stateOutcome.data, path);
    } else {
      next = clonePending(pending);
      if (!stateOutcome.ok && current && request > appliedFetch) {
        appliedFetch = request;
        reportRefreshFailure = true;
      }
      next.retrying = next.retrying.filter((item) => item !== path);
      if (next.pendingKnown) {
        const listed = new Set(next.pending);
        next.retrying = next.retrying.filter((item) => listed.has(item));
      }
    }

    publishPending(next);
    syncBlockedPending();
    if (!current) {
      return;
    }
    const stillPending = !next.pendingKnown || next.pending.includes(path);
    if (!retryOutcome.ok && stillPending) {
      deps.reportFailure(RETRY_TITLE, normalizedFailure(retryOutcome));
    }
    if (reportRefreshFailure && !stateOutcome.ok) {
      deps.reportFailure(REFRESH_TITLE, normalizedFailure(stateOutcome));
    }
  }

  return {
    get() {
      return view;
    },

    load,

    async pick() {
      const token = ++rootVersion;
      interferenceSeq += 1;
      pickInFlight = true;
      set(pickingView());
      let outcome: Outcome<RootInfo | null>;
      try {
        outcome = await deps.pickRoot();
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }
      pickInFlight = false;
      if (token !== rootVersion) {
        return;
      }
      rootVersion += 1;
      interferenceSeq += 1;
      // 取消时 data 是 null：停在选夹界面，不算失败，也不刷新 pending。
      if (!outcome.ok) {
        set(pickingView());
        syncBlockedPending();
        deps.reportFailure(PICK_TITLE, normalizedFailure(outcome));
      } else if (outcome.data !== null) {
        set(
          readyView(
            outcome.data.path,
            outcome.data.gen,
            outcome.data.recovered === true,
            pending,
          ),
        );
        syncBlockedPending();
      } else {
        return;
      }
      await refreshPending();
    },

    async retry() {
      rootVersion += 1;
      interferenceSeq += 1;
      set({ status: "loading" });
      await load();
    },

    refreshPending,

    retryPending(path) {
      const inFlight = retryCalls.get(path);
      if (inFlight !== undefined) {
        return inFlight;
      }
      if (!canRetry(path)) {
        return Promise.resolve();
      }
      const run = runRetry(path).finally(() => {
        retryCalls.delete(path);
      });
      retryCalls.set(path, run);
      return run;
    },

    setRoot(root, gen, recovered = false) {
      rootVersion += 1;
      interferenceSeq += 1;
      pending = clonePending(pending);
      set(readyView(root, gen, recovered, pending));
      syncBlockedPending();
    },

    clearRoot() {
      rootVersion += 1;
      interferenceSeq += 1;
      pending = clonePending(pending);
      set(pickingView());
      syncBlockedPending();
    },

    takeRecovered() {
      if (view.status !== "ready" || view.recovered !== true) {
        return false;
      }
      set(readyView(view.root, view.gen, false, pending));
      return true;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
