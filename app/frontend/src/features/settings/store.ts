import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import {
  checkForUpdate,
  GITHUB_REPO_URL,
  UPDATE_FAILED_MESSAGE,
  type UpdateCheckResult,
} from "./update.ts";

export type SettingsTab = "appearance" | "workspace" | "about";

export type WorkspaceActionResult =
  | { status: "done" }
  | { status: "cancelled" }
  | { status: "failed"; message: string };

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "latest" }
  | { status: "available"; version: string; url: string }
  | { status: "failed"; message: string };

export interface SettingsState {
  open: boolean;
  tab: SettingsTab;
  update: UpdateState;
  workspaceBusy: "change" | "unbind" | null;
  workspaceError: string | null;
  confirmUnbind: boolean;
  linkError: string | null;
  repoUrl: string;
}

export interface SettingsDeps {
  repoUrl?: string;
  checkUpdate?: (repoUrl: string) => Promise<UpdateCheckResult>;
  openExternal?: (url: string) => Promise<Outcome<unknown>>;
  changeWorkspace?: () => Promise<WorkspaceActionResult>;
  unbindWorkspace?: () => Promise<WorkspaceActionResult>;
}

export interface SettingsStore {
  get(): SettingsState;
  /** 打开设置弹窗：固定回到外观页并清掉上次的临时错误。 */
  open(): void;
  close(): void;
  setTab(tab: SettingsTab): void;
  /** 手动检查更新；没有仓库地址或检查中时不重复发。 */
  checkUpdate(): Promise<void>;
  /** 调外部浏览器打开仓库或发布页；失败留在关于页内联提示。 */
  openExternal(url: string): Promise<void>;
  /** 更换工作区：先由 app 编排 flush、选夹与重建会话。 */
  changeWorkspace(): Promise<void>;
  requestUnbind(): void;
  cancelUnbind(): void;
  /** 确认解除绑定：先由 app 编排 flush 与 unbindRoot，再重建会话。 */
  unbindWorkspace(): Promise<void>;
  subscribe(listener: () => void): () => void;
}

function initialState(repoUrl: string): SettingsState {
  return {
    open: false,
    tab: "appearance",
    update: { status: "idle" },
    workspaceBusy: null,
    workspaceError: null,
    confirmUnbind: false,
    linkError: null,
    repoUrl,
  };
}

/** 设置弹窗状态：三个分页、主题以外的关于页操作与工作区动作的忙碌/错误。 */
export function createSettingsStore(deps: SettingsDeps = {}): SettingsStore {
  const repoUrl = deps.repoUrl ?? GITHUB_REPO_URL;
  let state = initialState(repoUrl);
  let updateToken = 0;
  const listeners = new Set<() => void>();

  function set(next: SettingsState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  async function check(): Promise<void> {
    if (state.update.status === "checking" || state.repoUrl === "") {
      return;
    }
    const token = ++updateToken;
    set({ ...state, update: { status: "checking" }, linkError: null });
    let result: UpdateCheckResult;
    try {
      result =
        deps.checkUpdate === undefined
          ? await checkForUpdate({ repoUrl: state.repoUrl })
          : await deps.checkUpdate(state.repoUrl);
    } catch {
      result = { status: "failed" };
    }
    if (token !== updateToken) {
      return;
    }
    if (result.status === "latest") {
      set({ ...state, update: { status: "latest" } });
    } else if (result.status === "available") {
      set({
        ...state,
        update: { status: "available", version: result.version, url: result.url },
      });
    } else {
      set({ ...state, update: { status: "failed", message: UPDATE_FAILED_MESSAGE } });
    }
  }

  async function runWorkspace(
    kind: "change" | "unbind",
    action: (() => Promise<WorkspaceActionResult>) | undefined,
  ): Promise<void> {
    if (state.workspaceBusy !== null) {
      return;
    }
    set({ ...state, workspaceBusy: kind, workspaceError: null, confirmUnbind: false });
    let result: WorkspaceActionResult;
    try {
      result =
        action === undefined
          ? { status: "failed", message: messageOf(undefined) }
          : await action();
    } catch {
      result = { status: "failed", message: messageOf(undefined) };
    }
    if (result.status === "done") {
      set({ ...state, open: false, workspaceBusy: null, workspaceError: null, confirmUnbind: false });
      return;
    }
    if (result.status === "cancelled") {
      set({ ...state, workspaceBusy: null, workspaceError: null });
      return;
    }
    set({ ...state, workspaceBusy: null, workspaceError: result.message });
  }

  return {
    get() {
      return state;
    },

    open() {
      if (state.open) {
        return;
      }
      updateToken += 1;
      set({
        ...state,
        open: true,
        tab: "appearance",
        update: { status: "idle" },
        workspaceError: null,
        confirmUnbind: false,
        linkError: null,
      });
    },

    close() {
      if (!state.open || state.workspaceBusy !== null) {
        return;
      }
      updateToken += 1;
      set({
        ...state,
        open: false,
        confirmUnbind: false,
        workspaceError: null,
        linkError: null,
      });
    },

    setTab(tab) {
      if (state.tab === tab) {
        return;
      }
      set({ ...state, tab });
    },

    checkUpdate: check,

    async openExternal(url) {
      if (deps.openExternal === undefined) {
        set({ ...state, linkError: messageOf(undefined) });
        return;
      }
      let outcome: Outcome<unknown>;
      try {
        outcome = await deps.openExternal(url);
      } catch {
        outcome = { ok: false, code: 0, message: messageOf(undefined) };
      }
      if (!outcome.ok) {
        set({ ...state, linkError: outcome.message });
        return;
      }
      set({ ...state, linkError: null });
    },

    changeWorkspace() {
      return runWorkspace("change", deps.changeWorkspace);
    },

    requestUnbind() {
      if (state.workspaceBusy !== null) {
        return;
      }
      set({ ...state, confirmUnbind: true, workspaceError: null });
    },

    cancelUnbind() {
      if (!state.confirmUnbind) {
        return;
      }
      set({ ...state, confirmUnbind: false });
    },

    unbindWorkspace() {
      return runWorkspace("unbind", deps.unbindWorkspace);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
