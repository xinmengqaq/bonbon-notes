import { noteKey } from "../../shared/target.ts";
import type { NoteRef } from "../../shared/types.ts";

/** 打开的页签按目标身份（path + id）区分；同 id 多份文件各开各的页签。 */
export interface WorkspaceState {
  tabs: NoteRef[];
  active: NoteRef | null;
}

export interface WorkspaceStore {
  get(): WorkspaceState;
  /** 打开一篇；已经开着就切过去，不重复加页签。 */
  open(ref: NoteRef): void;
  /** 切到已经打开的页签；key 是 noteKey(ref)；没开着时不动。 */
  activate(key: string): void;
  /** 关掉一个页签；关的是当前页就选它右边那篇，没有就选左边。 */
  close(key: string): void;
  /** 同一身份显式改名：保留原页签位置与选中态，不按 id 配对。 */
  rename(previous: NoteRef, next: NoteRef): void;
  subscribe(listener: () => void): () => void;
}

const EMPTY: WorkspaceState = { tabs: [], active: null };

function sameRef(a: NoteRef | null, b: NoteRef | null): boolean {
  if (a === null || b === null) {
    return a === b;
  }
  return noteKey(a) === noteKey(b);
}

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

    open(ref) {
      const key = noteKey(ref);
      const existing = state.tabs.find((tab) => noteKey(tab) === key);
      if (existing !== undefined) {
        if (!sameRef(state.active, existing)) {
          set({ tabs: state.tabs, active: existing });
        }
        return;
      }
      set({ tabs: [...state.tabs, ref], active: ref });
    },

    activate(key) {
      const tab = state.tabs.find((item) => noteKey(item) === key);
      if (tab === undefined || sameRef(state.active, tab)) {
        return;
      }
      set({ tabs: state.tabs, active: tab });
    },

    close(key) {
      const index = state.tabs.findIndex((item) => noteKey(item) === key);
      if (index === -1) {
        return;
      }
      const tabs = state.tabs.filter((item) => noteKey(item) !== key);
      const closing = state.tabs[index]!;
      if (!sameRef(state.active, closing)) {
        set({ tabs, active: state.active });
        return;
      }
      const neighbor = tabs[Math.min(index, tabs.length - 1)] ?? null;
      set({ tabs, active: neighbor });
    },

    rename(previous, next) {
      const oldKey = noteKey(previous);
      const newKey = noteKey(next);
      if (oldKey === newKey) {
        return;
      }
      const index = state.tabs.findIndex((item) => noteKey(item) === oldKey);
      if (index === -1) {
        return;
      }
      const tabs: NoteRef[] = [];
      for (const item of state.tabs) {
        if (noteKey(item) === oldKey) {
          if (!tabs.some((tab) => noteKey(tab) === newKey)) {
            tabs.push(next);
          }
          continue;
        }
        if (noteKey(item) === newKey) {
          continue;
        }
        tabs.push(item);
      }
      const active =
        state.active !== null && noteKey(state.active) === oldKey ? next : state.active;
      set({ tabs, active });
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
