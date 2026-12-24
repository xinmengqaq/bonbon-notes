import type { Failed, Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import { DEFAULT_EDITOR_WIDTH, isValidEditorWidth } from "../../shared/editorWidth.ts";

export interface EditorWidthDeps {
  getEditorWidth(): Promise<Outcome<number>>;
  updateEditorWidth(width: number): Promise<Outcome<number>>;
  /** 保存失败并回滚后通知根层；不阻断编辑。 */
  onError?: (failure: Failed) => void;
}

export interface EditorWidthStore {
  get(): number;
  /** 启动后读一次用户级偏好；失败静默保留默认，不覆盖文件。 */
  load(): Promise<void>;
  /** 先本地生效，再串行写盘；失败回滚到上次确认落盘的值。 */
  selectWidth(width: number): Promise<void>;
  subscribe(listener: () => void): () => void;
}

export function createEditorWidthStore(deps: EditorWidthDeps): EditorWidthStore {
  let width = DEFAULT_EDITOR_WIDTH;
  let persisted = DEFAULT_EDITOR_WIDTH;
  let touched = false;
  let loadToken = 0;
  let writing: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function set(next: number): void {
    if (next === width) {
      return;
    }
    width = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return width;
    },

    async load() {
      const token = ++loadToken;
      let outcome: Outcome<number>;
      try {
        outcome = await deps.getEditorWidth();
      } catch {
        return;
      }
      if (token !== loadToken || touched || !outcome.ok || !isValidEditorWidth(outcome.data)) {
        return;
      }
      persisted = outcome.data;
      set(persisted);
    },

    selectWidth(next) {
      if (!isValidEditorWidth(next)) {
        return Promise.resolve();
      }
      if (next === width) {
        return writing ?? Promise.resolve();
      }
      touched = true;
      loadToken += 1;
      set(next);
      if (writing !== null) {
        return writing;
      }
      writing = (async () => {
        try {
          while (width !== persisted) {
            const target = width;
            let outcome: Outcome<number>;
            try {
              outcome = await deps.updateEditorWidth(target);
            } catch {
              outcome = { ok: false, code: 0, message: messageOf(undefined) };
            }
            if (outcome.ok) {
              persisted = isValidEditorWidth(outcome.data) ? outcome.data : target;
              if (width === target && persisted !== target) {
                set(persisted);
              }
              continue;
            }
            if (width !== target) {
              // 用户已经改了新值：旧目标失败不挡最新选择，继续写最新值。
              continue;
            }
            set(persisted);
            deps.onError?.(outcome);
            return;
          }
        } finally {
          writing = null;
        }
      })();
      return writing;
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
