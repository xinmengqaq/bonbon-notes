import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { Settings } from "../../shared/types.ts";

export type Theme = "default" | "blossom";

export function isTheme(value: unknown): value is Theme {
  return value === "default" || value === "blossom";
}

/** 全局主题只动 html[data-theme]：default 删除属性，blossom 设成 blossom。 */
export function applyTheme(theme: Theme): void {
  const root = globalThis.document?.documentElement;
  if (root === undefined) {
    return;
  }
  if (theme === "blossom") {
    root.dataset.theme = "blossom";
  } else {
    root.removeAttribute("data-theme");
  }
}

export interface ThemeState {
  theme: Theme;
  error: string | null;
}

export interface ThemeDeps {
  getSettings(): Promise<Outcome<Settings>>;
  updateSettings(theme: string): Promise<Outcome<Settings>>;
  /** 默认改 document.documentElement；测试注入 spy。 */
  apply?(theme: Theme): void;
}

export interface ThemeStore {
  get(): ThemeState;
  /** 启动时尽早读一次用户级偏好并应用；失败不打扰用户。 */
  load(): Promise<void>;
  /** 立即应用并写盘；写失败回滚到上一次确认落盘的主题并给出内联错误。 */
  select(theme: Theme): Promise<void>;
  subscribe(listener: () => void): () => void;
}

function themeOf(data: unknown, fallback: Theme): Theme {
  if (data !== null && typeof data === "object") {
    const value = (data as { theme?: unknown }).theme;
    if (isTheme(value)) {
      return value;
    }
  }
  return fallback;
}

/**
 * 主题偏好的唯一前端状态。写入按目标串行：快速连点时只让后端按最新选择落下，
 * 失败回滚到最后一次确认落盘的主题；load 迟到的结果不能盖掉用户已经点的新选择。
 */
export function createThemeStore(deps: ThemeDeps): ThemeStore {
  const apply = deps.apply ?? applyTheme;
  let state: ThemeState = { theme: "default", error: null };
  let persisted: Theme = "default";
  let loadToken = 0;
  let syncing: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function set(next: ThemeState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function sync(): Promise<void> {
    if (syncing !== null) {
      return syncing;
    }
    syncing = (async () => {
      try {
        while (state.theme !== persisted) {
          const target = state.theme;
          let outcome: Outcome<Settings>;
          try {
            outcome = await deps.updateSettings(target);
          } catch {
            outcome = { ok: false, code: 0, message: messageOf(undefined) };
          }
          if (outcome.ok) {
            persisted = themeOf(outcome.data, target);
            if (state.theme === target && persisted !== target) {
              apply(persisted);
              set({ theme: persisted, error: null });
            } else if (state.error !== null) {
              set({ ...state, error: null });
            }
            continue;
          }
          if (state.theme !== target) {
            // 用户已经点了别的主题：这次失败的是旧目标，继续把最新选择写下去。
            continue;
          }
          apply(persisted);
          set({ theme: persisted, error: outcome.message });
          return;
        }
      } finally {
        syncing = null;
      }
    })();
    return syncing;
  }

  return {
    get() {
      return state;
    },

    async load() {
      const token = ++loadToken;
      let outcome: Outcome<Settings>;
      try {
        outcome = await deps.getSettings();
      } catch {
        return;
      }
      if (token !== loadToken || !outcome.ok) {
        return;
      }
      const theme = themeOf(outcome.data, "default");
      persisted = theme;
      apply(theme);
      set({ theme, error: null });
    },

    select(theme) {
      if (theme === state.theme) {
        return Promise.resolve();
      }
      loadToken += 1;
      apply(theme);
      set({ theme, error: null });
      return sync();
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
