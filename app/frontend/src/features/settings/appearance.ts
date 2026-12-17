import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { Settings } from "../../shared/types.ts";

export type Theme = "default" | "blossom";
export type CodeBlockMode = "compact" | "full";

export function isTheme(value: unknown): value is Theme {
  return value === "default" || value === "blossom";
}

export function isCodeBlockMode(value: unknown): value is CodeBlockMode {
  return value === "compact" || value === "full";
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

/** 代码块偏好只动 html[data-code-block]：收紧删除属性（默认样式），全开设成 full。 */
export function applyCodeBlock(mode: CodeBlockMode): void {
  const root = globalThis.document?.documentElement;
  if (root === undefined) {
    return;
  }
  if (mode === "full") {
    root.dataset.codeBlock = "full";
  } else {
    root.removeAttribute("data-code-block");
  }
}

export interface AppearanceState {
  theme: Theme;
  codeBlock: CodeBlockMode;
  error: string | null;
}

export interface AppearanceDeps {
  getSettings(): Promise<Outcome<Settings>>;
  updateSettings(theme: string, codeBlock: string): Promise<Outcome<Settings>>;
  /** 默认改 document.documentElement；测试注入 spy。 */
  applyTheme?(theme: Theme): void;
  applyCodeBlock?(mode: CodeBlockMode): void;
}

export interface AppearanceStore {
  get(): AppearanceState;
  /** 启动时尽早读一次用户级偏好并应用；失败不打扰用户。 */
  load(): Promise<void>;
  /** 立即应用并写盘；写失败回滚到上一次确认落盘的偏好并给出内联错误。 */
  selectTheme(theme: Theme): Promise<void>;
  selectCodeBlock(mode: CodeBlockMode): Promise<void>;
  subscribe(listener: () => void): () => void;
}

interface AppearanceValues {
  theme: Theme;
  codeBlock: CodeBlockMode;
}

const DEFAULT_VALUES: AppearanceValues = { theme: "default", codeBlock: "compact" };

function appearanceOf(data: unknown, fallback: AppearanceValues): AppearanceValues {
  if (data === null || typeof data !== "object") {
    return fallback;
  }
  const value = data as { theme?: unknown; codeBlock?: unknown };
  return {
    theme: isTheme(value.theme) ? value.theme : fallback.theme,
    codeBlock: isCodeBlockMode(value.codeBlock) ? value.codeBlock : fallback.codeBlock,
  };
}

/**
 * 外观偏好的唯一前端状态（主题与代码块展示）。写入按当前选择串行：
 * 快速连点时只让后端按最新组合落下，失败回滚到最后一次确认落盘的组合；
 * load 迟到的结果不能盖掉用户已经点的新选择。
 */
export function createAppearanceStore(deps: AppearanceDeps): AppearanceStore {
  const setDocumentTheme = deps.applyTheme ?? applyTheme;
  const setDocumentCodeBlock = deps.applyCodeBlock ?? applyCodeBlock;
  let state: AppearanceState = { ...DEFAULT_VALUES, error: null };
  let persisted: AppearanceValues = { ...DEFAULT_VALUES };
  let loadToken = 0;
  let syncing: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function set(next: AppearanceState): void {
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
        while (state.theme !== persisted.theme || state.codeBlock !== persisted.codeBlock) {
          const target: AppearanceValues = { theme: state.theme, codeBlock: state.codeBlock };
          let outcome: Outcome<Settings>;
          try {
            outcome = await deps.updateSettings(target.theme, target.codeBlock);
          } catch {
            outcome = { ok: false, code: 0, message: messageOf(undefined) };
          }
          if (outcome.ok) {
            persisted = appearanceOf(outcome.data, target);
            const stillTarget =
              state.theme === target.theme && state.codeBlock === target.codeBlock;
            if (
              stillTarget &&
              (persisted.theme !== target.theme || persisted.codeBlock !== target.codeBlock)
            ) {
              setDocumentTheme(persisted.theme);
              setDocumentCodeBlock(persisted.codeBlock);
              set({
                theme: persisted.theme,
                codeBlock: persisted.codeBlock,
                error: null,
              });
            } else if (state.error !== null) {
              set({ ...state, error: null });
            }
            continue;
          }
          if (state.theme !== target.theme || state.codeBlock !== target.codeBlock) {
            // 用户已经改了别的选项：这次失败的是旧目标，继续把最新选择写下去。
            continue;
          }
          setDocumentTheme(persisted.theme);
          setDocumentCodeBlock(persisted.codeBlock);
          set({
            theme: persisted.theme,
            codeBlock: persisted.codeBlock,
            error: outcome.message,
          });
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
      const next = appearanceOf(outcome.data, DEFAULT_VALUES);
      persisted = next;
      setDocumentTheme(next.theme);
      setDocumentCodeBlock(next.codeBlock);
      set({ ...next, error: null });
    },

    selectTheme(theme) {
      if (theme === state.theme) {
        return Promise.resolve();
      }
      loadToken += 1;
      setDocumentTheme(theme);
      set({ ...state, theme, error: null });
      return sync();
    },

    selectCodeBlock(codeBlock) {
      if (codeBlock === state.codeBlock) {
        return Promise.resolve();
      }
      loadToken += 1;
      setDocumentCodeBlock(codeBlock);
      set({ ...state, codeBlock, error: null });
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
