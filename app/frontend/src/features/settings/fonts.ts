import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";

export const fontGroups = [
  {
    key: "body", label: "默认字体",
    choices: { system: "系统字体", theme: "跟随主题", yahei: "微软雅黑", song: "宋体", kai: "楷体" },
  },
  {
    key: "code", label: "代码字体",
    choices: { jetbrains: "JetBrains Mono", consolas: "Consolas", courier: "Courier New" },
  },
] as const;

type FontKey = (typeof fontGroups)[number]["key"];
type Fonts = Record<FontKey, string>;
interface FontApi {
  getFonts(): Promise<Outcome<Fonts>>;
  updateFonts(previous: Fonts, next: Fonts): Promise<Outcome<Fonts>>;
}

const defaults: Fonts = { body: "system", code: "jetbrains" };

/** 字体单独落盘，读取成功前不能拿默认值覆盖另一项。 */
export function createFontStore(api: FontApi) {
  const listeners = new Set<() => void>();
  let saved = defaults;
  let state: { fonts: Fonts; ready: boolean; error: string | null } = {
    fonts: defaults, ready: false, error: null,
  };
  let writing = false;
  let loading = false;

  function apply(fonts: Fonts, ready: boolean, error: string | null = null) {
    state = { fonts, ready, error };
    const root = document.documentElement;
    root.dataset.bodyFont = fonts.body;
    root.dataset.codeFont = fonts.code;
    listeners.forEach((listener) => listener());
  }

  async function load() {
    if (loading || writing || state.ready) return;
    loading = true;
    const result = await api.getFonts();
    loading = false;
    if (!result.ok) {
      apply(saved, false, result.message);
      return;
    }
    if (!result.data || !fontGroups.every(({ key, choices }) => Object.hasOwn(choices, result.data[key]))) {
      apply(saved, false, messageOf(undefined));
      return;
    }
    saved = result.data;
    apply(saved, true);
  }

  async function select(key: FontKey, value: string) {
    if (!state.ready || state.fonts[key] === value) return;
    apply({ ...state.fonts, [key]: value }, true);
    if (writing) return;
    writing = true;
    try {
      while (state.fonts.body !== saved.body || state.fonts.code !== saved.code) {
        const next = state.fonts;
        const result = await api.updateFonts(saved, next);
        if (!result.ok) {
          apply(saved, false, result.message);
          return;
        }
        saved = next;
      }
    } finally {
      writing = false;
    }
  }

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load,
    select,
  };
}

export type FontStore = ReturnType<typeof createFontStore>;
