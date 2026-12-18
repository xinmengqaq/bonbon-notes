import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { BootState, RootInfo } from "../../shared/types.ts";

/** 某个待恢复库根最近一次重试或刷新失败的用户文案；不含系统错误原文。 */
export interface PendingError {
  path: string;
  message: string;
}

/** 启动时从 BootState 带来的待恢复列表及重试状态；pendingKnown=false 表示配置读失败/未知，不是可信空列表。 */
export interface PendingView {
  pending: string[];
  pendingKnown: boolean;
  /** 正在重试的路径；同一路径在途时不会重复发请求。 */
  retrying: string[];
  /** 每个路径最近一次重试/刷新失败原因；后端确认路径移除后同步清理。 */
  errors: readonly PendingError[];
  /** 刷新待恢复列表失败的用户文案；刷新成功后清空。 */
  refreshError: string | null;
}

/** 启动状态机：一步一步走到进库，或者停在首启 / 失败页。 */
export type BootView =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | ({ status: "picking"; message: string | null } & PendingView)
  | ({ status: "ready"; root: string; gen: number; recovered?: boolean } & PendingView);

type PendingBootView =
  | Extract<BootView, { status: "picking" }>
  | Extract<BootView, { status: "ready" }>;

/** 启动要问后端的事情；测试传假函数，不碰桥。 */
export interface BootDeps {
  bootState(): Promise<Outcome<BootState>>;
  pickRoot(): Promise<Outcome<RootInfo | null>>;
  /** 只重试后端已登记的待恢复库根；不切换当前库。 */
  retryPendingRoot(path: string): Promise<Outcome<unknown>>;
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
  /** 工作区页换根成功后同步新库根与代际；recovered 走同一个一次性提示。 */
  setRoot(root: string, gen: number, recovered?: boolean): void;
  /** 解除绑定成功后回首启选夹页。 */
  clearRoot(): void;
  /** 一次性消费恢复信号：第一次返回 true 后清零，重复渲染或读状态不会再提示。 */
  takeRecovered(): boolean;
  subscribe(listener: () => void): () => void;
}

function emptyPending(): PendingView {
  return { pending: [], pendingKnown: false, retrying: [], errors: [], refreshError: null };
}

function clonePending(pending: PendingView): PendingView {
  return {
    pending: [...pending.pending],
    pendingKnown: pending.pendingKnown,
    retrying: [...pending.retrying],
    errors: pending.errors.map((item) => ({ path: item.path, message: item.message })),
    refreshError: pending.refreshError,
  };
}

function withoutRefreshError(pending: PendingView): PendingView {
  const next = clonePending(pending);
  next.refreshError = null;
  return next;
}

function hasPendingIssue(view: PendingView): boolean {
  return !view.pendingKnown || view.pending.length > 0;
}

function pickingMessage(message: string | null, pending: PendingView): string | null {
  if (hasPendingIssue(pending)) {
    return message ?? messageOf(2008);
  }
  return message === messageOf(2008) ? null : message;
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
  return {
    status: "picking",
    message: pickingMessage(view.message, pending),
    ...clonePending(pending),
  };
}

/** 刷新待恢复列表只同步 pending 字段，不能改写当前 pick 的结果/错误提示。 */
function viewKeepingMessage(view: PendingBootView, pending: PendingView): BootView {
  if (view.status === "ready") {
    return readyView(view.root, view.gen, view.recovered === true, pending);
  }
  return { status: "picking", message: view.message, ...clonePending(pending) };
}

function fromBoot(state: BootState, pending: PendingView): BootView {
  if (state.root !== null) {
    return readyView(state.root, state.gen, state.recovered === true, pending);
  }
  // 待恢复库根或未知列表都说明启动恢复可能有问题；不能当作普通首启，也不带路径或系统错误原文。
  return {
    status: "picking",
    message: hasPendingIssue(pending) ? messageOf(2008) : null,
    ...clonePending(pending),
  };
}

function upsertError(
  errors: readonly PendingError[],
  path: string,
  message: string,
): PendingError[] {
  let found = false;
  const next = errors.map((item) => {
    if (item.path !== path) {
      return { path: item.path, message: item.message };
    }
    found = true;
    return { path, message };
  });
  if (!found) {
    next.push({ path, message });
  }
  return next;
}

function userMessage(message: string): string {
  return message === "" ? messageOf(undefined) : message;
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
  const retryCalls = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();

  function set(next: BootView): void {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function publishPending(next: PendingView): void {
    pending = clonePending(next);
    if (view.status === "picking" || view.status === "ready") {
      set(viewWithPending(view, pending));
    }
  }

  function pickingView(message: string | null): BootView {
    // 列表未知或仍有待恢复项时，选夹取消/失败也不能退回“普通首启无异常”。
    const text = message ?? (hasPendingIssue(pending) ? messageOf(2008) : null);
    return { status: "picking", message: text, ...clonePending(pending) };
  }

  function pendingFromLoad(state: BootState): PendingView {
    const list = [...(state.pending ?? [])];
    const known = state.pendingKnown === true;
    const retrying = [...pending.retrying];
    const errors = pending.errors.map((item) => ({ path: item.path, message: item.message }));
    if (!known) {
      // 未知列表不能当可信空列表，保留上次可信路径，也不据此清理重试/错误状态。
      return {
        pending: [...pending.pending],
        pendingKnown: false,
        retrying,
        errors,
        refreshError: null,
      };
    }
    const listed = new Set(list);
    return {
      pending: list,
      pendingKnown: true,
      retrying: retrying.filter((path) => listed.has(path)),
      errors: errors.filter((item) => listed.has(item.path)),
      refreshError: null,
    };
  }

  function pendingFromRefresh(state: BootState, dropPath: string | null): PendingView {
    const retrying = pending.retrying.filter((path) => dropPath === null || path !== dropPath);
    const errors = pending.errors.map((item) => ({ path: item.path, message: item.message }));
    if (state.pendingKnown !== true) {
      // 配置读不到时保留上次可信清单，只标记未知，不能把已有待恢复项清空。
      return {
        pending: [...pending.pending],
        pendingKnown: false,
        retrying,
        errors,
        refreshError: null,
      };
    }
    const list = [...(state.pending ?? [])];
    const listed = new Set(list);
    return {
      pending: list,
      pendingKnown: true,
      retrying: retrying.filter((path) => listed.has(path)),
      errors: errors.filter((item) => listed.has(item.path)),
      refreshError: null,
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
      return;
    }
    // 已有可信视图时保留待恢复清单与当前界面，不能当作空列表或整页失败。
    if (view.status === "picking" || view.status === "ready") {
      if (request <= appliedFetch) {
        return;
      }
      appliedFetch = request;
      const next = clonePending(pending);
      if (next.pendingKnown) {
        const listed = new Set(next.pending);
        next.retrying = next.retrying.filter((item) => listed.has(item));
        next.errors = next.errors.filter((item) => listed.has(item.path));
      }
      next.refreshError = userMessage(outcome.message);
      pending = next;
      set(viewKeepingMessage(view, next));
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
      set(viewKeepingMessage(view, next));
      return;
    }
    if (request <= appliedFetch) {
      return;
    }
    appliedFetch = request;
    const next = clonePending(pending);
    if (next.pendingKnown) {
      const listed = new Set(next.pending);
      next.retrying = next.retrying.filter((item) => listed.has(item));
      next.errors = next.errors.filter((item) => listed.has(item.path));
    }
    next.refreshError = userMessage(outcome.message);
    pending = next;
    set(viewKeepingMessage(view, next));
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
    const retryError = retryOutcome.ok ? null : userMessage(retryOutcome.message);

    // 无论重试结果如何都以重新取得的 BootState 为准，不在前端按结果自行移除。
    const request = ++fetchSeq;
    let stateOutcome: Outcome<BootState>;
    try {
      stateOutcome = await deps.bootState();
    } catch {
      stateOutcome = { ok: false, code: 0, message: messageOf(undefined) };
    }
    const refreshError = stateOutcome.ok ? null : userMessage(stateOutcome.message);

    const current = interferenceSeq === interference && !pickInFlight;
    let next: PendingView;
    if (stateOutcome.ok && current && request > appliedFetch) {
      appliedFetch = request;
      next = pendingFromRefresh(stateOutcome.data, path);
    } else {
      next = clonePending(pending);
      if (!stateOutcome.ok && current && request > appliedFetch) {
        appliedFetch = request;
        next.refreshError = refreshError ?? messageOf(undefined);
      }
      next.retrying = next.retrying.filter((item) => item !== path);
      if (next.pendingKnown) {
        const listed = new Set(next.pending);
        next.retrying = next.retrying.filter((item) => listed.has(item));
        next.errors = next.errors.filter((item) => listed.has(item.path));
      }
    }

    const message = retryError ?? refreshError;
    if (next.pendingKnown) {
      const listed = new Set(next.pending);
      if (!listed.has(path)) {
        next.errors = next.errors.filter((item) => item.path !== path);
      } else if (message !== null) {
        next.errors = upsertError(next.errors, path, message);
      }
    } else if (message !== null) {
      next.errors = upsertError(next.errors, path, message);
    }

    publishPending(next);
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
      set(pickingView(null));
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
        pending = withoutRefreshError(pending);
        set(pickingView(outcome.message));
      } else if (outcome.data !== null) {
        pending = withoutRefreshError(pending);
        set(
          readyView(
            outcome.data.path,
            outcome.data.gen,
            outcome.data.recovered === true,
            pending,
          ),
        );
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
      pending = withoutRefreshError(pending);
      set(readyView(root, gen, recovered, pending));
    },

    clearRoot() {
      rootVersion += 1;
      interferenceSeq += 1;
      pending = withoutRefreshError(pending);
      set(pickingView(hasPendingIssue(pending) ? messageOf(2008) : null));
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
