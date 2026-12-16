/** 打开的页签与当前页都用笔记 id 认；标题、封面等显示数据从 api 的副本取。 */
export interface WorkspaceState {
  tabs: string[];
  activeId: string | null;
}

export interface WorkspaceStore {
  get(): WorkspaceState;
  /** 打开一篇；已经开着就切过去，不重复加页签。 */
  open(id: string): void;
  /** 切到已经打开的页签；没开着时不动。 */
  activate(id: string): void;
  /** 关掉一篇；关的是当前页就选它右边那篇，没有就选左边。 */
  close(id: string): void;
  subscribe(listener: () => void): () => void;
}

const EMPTY: WorkspaceState = { tabs: [], activeId: null };

export function createWorkspaceStore(): WorkspaceStore {
  let state = EMPTY;
  const listeners = new Set<() => void>();

  function set(next: WorkspaceState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return state;
    },

    open(id) {
      if (state.tabs.includes(id)) {
        if (state.activeId !== id) {
          set({ tabs: state.tabs, activeId: id });
        }
        return;
      }
      set({ tabs: [...state.tabs, id], activeId: id });
    },

    activate(id) {
      if (state.activeId === id || !state.tabs.includes(id)) {
        return;
      }
      set({ tabs: state.tabs, activeId: id });
    },

    close(id) {
      const index = state.tabs.indexOf(id);
      if (index === -1) {
        return;
      }
      const tabs = state.tabs.filter((tab) => tab !== id);
      if (state.activeId !== id) {
        set({ tabs, activeId: state.activeId });
        return;
      }
      const neighbor = tabs[Math.min(index, tabs.length - 1)] ?? null;
      set({ tabs, activeId: neighbor });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
