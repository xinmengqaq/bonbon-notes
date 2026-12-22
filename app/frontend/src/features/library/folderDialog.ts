/*
 * 新建文件夹弹窗的状态与提交（纯逻辑，不含 JSX）。
 * 目录归属与位置由调用方传入；名称校验与重名规则归后端，失败保留输入并按字段显示。
 */
import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { CreateFolderData } from "../../shared/types.ts";

/** 调用 api.createFolder：父目录（"" 为库根）与清理前名称。 */
export type CreateFolderRequest = (
  parent: string,
  name: string,
) => Promise<Outcome<CreateFolderData>>;

export type FolderDialogErrorField = "name" | "location" | null;

export interface FolderDialogState {
  open: boolean;
  /** 将创建到的父目录（"" 为根目录）；跨目录多选未定时为 null，必须由用户选择。 */
  parent: string | null;
  name: string;
  pending: boolean;
  error: string | null;
  errorField: FolderDialogErrorField;
}

export interface FolderDialogStore {
  get(): FolderDialogState;
  /** 打开弹窗；parent 为目标目录，null 表示需要用户先选位置。提交中不接受。 */
  open(parent?: string | null): void;
  setParent(parent: string): void;
  setName(name: string): void;
  /** 成功后关闭并返回实际创建的库根相对路径；失败保持打开并保留输入，返回 null。 */
  submit(): Promise<string | null>;
  close(): void;
  subscribe(listener: () => void): () => void;
}

const CLOSED: FolderDialogState = {
  open: false,
  parent: null,
  name: "",
  pending: false,
  error: null,
  errorField: null,
};

/** 名称与重名的校验错误（1002/1003/1004/1005）按名称字段显示；1001 是目标目录失效。 */
export function folderDialogErrorField(code: number): FolderDialogErrorField {
  if (code === 1002 || code === 1003 || code === 1004 || code === 1005) {
    return "name";
  }
  return code === 1001 ? "location" : null;
}

function fieldOf(code: number): FolderDialogErrorField {
  return folderDialogErrorField(code);
}

export function createFolderDialogStore(createFolder: CreateFolderRequest): FolderDialogStore {
  let state: FolderDialogState = CLOSED;
  const listeners = new Set<() => void>();

  function set(next: FolderDialogState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  return {
    get() {
      return state;
    },

    open(parent = "") {
      if (state.pending) {
        return;
      }
      set({
        open: true,
        parent,
        name: "",
        pending: false,
        error: null,
        errorField: null,
      });
    },

    setParent(parent) {
      if (!state.open || state.pending || state.parent === parent) {
        return;
      }
      set({ ...state, parent, error: null, errorField: null });
    },

    setName(name) {
      if (!state.open || state.pending || state.name === name) {
        return;
      }
      set({ ...state, name, error: null, errorField: null });
    },

    async submit() {
      if (!state.open || state.pending || state.parent === null) {
        return null;
      }
      const parent = state.parent;
      set({ ...state, pending: true });
      let outcome: Outcome<CreateFolderData>;
      try {
        outcome = await createFolder(parent, state.name);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }
      if (!state.open) {
        return null;
      }
      if (outcome.ok) {
        const path = outcome.data?.path;
        if (typeof path !== "string" || path === "") {
          set({ ...state, pending: false, error: messageOf(undefined), errorField: null });
          return null;
        }
        set(CLOSED);
        return path;
      }
      set({
        ...state,
        pending: false,
        error: outcome.message,
        errorField: fieldOf(outcome.code),
      });
      return null;
    },

    close() {
      if (!state.open || state.pending) {
        return;
      }
      set(CLOSED);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
