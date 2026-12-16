import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { BootState, RootInfo } from "../../shared/types.ts";

/** 启动状态机：一步一步走到进库，或者停在首启 / 失败页。 */
export type BootView =
  | { status: "loading" }
  | { status: "failed"; message: string }
  | { status: "picking"; message: string | null }
  | { status: "ready"; root: string; recovered?: boolean };

/** 启动要问后端的两件事；测试传假函数，不碰桥。 */
export interface BootDeps {
  bootState(): Promise<Outcome<BootState>>;
  pickRoot(): Promise<Outcome<RootInfo | null>>;
}

export interface BootStore {
  get(): BootView;
  load(): Promise<void>;
  pick(): Promise<void>;
  retry(): Promise<void>;
  /** 工作区页换根成功后同步新库根；recovered 走同一个一次性提示。 */
  setRoot(root: string, recovered?: boolean): void;
  /** 解除绑定成功后回首启选夹页。 */
  clearRoot(): void;
  /** 一次性消费恢复信号：第一次返回 true 后清零，重复渲染或读状态不会再提示。 */
  takeRecovered(): boolean;
  subscribe(listener: () => void): () => void;
}

function readyView(root: string, recovered: boolean): BootView {
  return recovered
    ? { status: "ready", root, recovered: true }
    : { status: "ready", root };
}

function fromBoot(state: BootState): BootView {
  if (state.root !== null) {
    return readyView(state.root, state.recovered === true);
  }
  // 待恢复库根说明上次恢复失败、库根被拦下；不能装作普通首启，也不带路径或系统错误原文。
  return {
    status: "picking",
    message: (state.pending?.length ?? 0) > 0 ? messageOf(2008) : null,
  };
}

export function createBootStore(deps: BootDeps): BootStore {
  let view: BootView = { status: "loading" };
  const listeners = new Set<() => void>();

  function set(next: BootView): void {
    view = next;
    for (const listener of listeners) {
      listener();
    }
  }

  async function load(): Promise<void> {
    const outcome = await deps.bootState();
    set(outcome.ok ? fromBoot(outcome.data) : { status: "failed", message: outcome.message });
  }

  return {
    get() {
      return view;
    },

    load,

    async pick() {
      set({ status: "picking", message: null });
      const outcome = await deps.pickRoot();
      // 取消时 data 是 null：停在选夹界面，不算失败。
      if (!outcome.ok) {
        set({ status: "picking", message: outcome.message });
      } else if (outcome.data !== null) {
        set(readyView(outcome.data.path, outcome.data.recovered === true));
      }
    },

    async retry() {
      set({ status: "loading" });
      await load();
    },

    setRoot(root, recovered = false) {
      set(readyView(root, recovered));
    },

    clearRoot() {
      set({ status: "picking", message: null });
    },

    takeRecovered() {
      if (view.status !== "ready" || view.recovered !== true) {
        return false;
      }
      set({ status: "ready", root: view.root });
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
