import type { Outcome } from "../../shared/call.ts";
import { messageOf } from "../../shared/errors.ts";
import type { PlatformInfo, UpdateDownloadResult, UpdateProgress } from "../../shared/types.ts";
import {
  checkForUpdate,
  GITHUB_REPO_URL,
  UPDATE_FAILED_MESSAGE,
  type InstallerDownload,
  type UpdateCheckResult,
} from "./update.ts";

export type SettingsTab = "appearance" | "about";

export type UpdateState =
  | { status: "idle" }
  | { status: "checking" }
  | { status: "latest" }
  | { status: "available"; version: string; url: string; installer: InstallerDownload | null }
  | { status: "failed"; message: string };

export type UpdateDownloadState =
  | { status: "idle" }
  | { status: "downloading"; received: number; total: number; source: string }
  | { status: "done"; path: string; fileName: string }
  | { status: "failed"; message: string };

/** 启动检查发现的新版本；只存在当前运行期间，点“查看”时带入关于页。 */
export interface UpdateNoticeData {
  version: string;
  url: string;
  installer: InstallerDownload | null;
}

export interface SettingsState {
  open: boolean;
  tab: SettingsTab;
  update: UpdateState;
  platform: PlatformInfo | null;
  download: UpdateDownloadState;
  linkError: string | null;
  notice: UpdateNoticeData | null;
  repoUrl: string;
}

export interface SettingsDeps {
  repoUrl?: string;
  checkUpdate?: (repoUrl: string, arch: string) => Promise<UpdateCheckResult>;
  openExternal?: (url: string) => Promise<Outcome<unknown>>;
  /** 检测当前 Windows 版本与架构；失败时关于页不显示系统行，仍可检查更新与打开发布页。 */
  getPlatform?: () => Promise<Outcome<PlatformInfo>>;
  subscribeUpdateProgress?: (listener: (progress: UpdateProgress) => void) => () => void;
  downloadUpdate?: (
    input: {
      url: string;
      fileName: string;
      size: number;
      version: string;
      sha256: string;
    },
    signal: AbortSignal,
  ) => Promise<Outcome<UpdateDownloadResult | null>>;
  openInstaller?: () => Promise<Outcome<unknown>>;
}

export interface SettingsStore {
  get(): SettingsState;
  /** 打开设置弹窗：固定回到外观页并清掉上次的临时错误。 */
  open(): void;
  close(): void;
  setTab(tab: SettingsTab): void;
  /** 手动检查更新；没有仓库地址、检查中或下载中时不重复发。 */
  checkUpdate(): Promise<void>;
  /** 启动后静默检查一次；有更高版本才显示右上角提示，失败或已是最新不打扰。 */
  checkStartupUpdate(): Promise<void>;
  dismissUpdateNotice(): void;
  /** 收起提示并打开关于页，直接带入启动检查结果，不重新检查。 */
  openUpdateFromNotice(): void;
  /** 下载匹配当前系统的安装包；进度由后端事件驱动，关闭设置会中止并清理未完成文件。 */
  downloadUpdate(): Promise<void>;
  /** 打开最近一次下载成功的安装包；失败留在关于页内联提示。 */
  openInstaller(): Promise<void>;
  /** 调外部浏览器打开仓库或发布页；失败留在关于页内联提示。 */
  openExternal(url: string): Promise<void>;
  subscribe(listener: () => void): () => void;
}

function initialState(repoUrl: string): SettingsState {
  return {
    open: false,
    tab: "appearance",
    update: { status: "idle" },
    platform: null,
    download: { status: "idle" },
    linkError: null,
    notice: null,
    repoUrl,
  };
}

/** 设置弹窗状态：外观与关于页操作。 */
export function createSettingsStore(deps: SettingsDeps = {}): SettingsStore {
  const repoUrl = deps.repoUrl ?? GITHUB_REPO_URL;
  let state = initialState(repoUrl);
  let updateToken = 0;
  let downloadToken = 0;
  let downloadAbort: AbortController | null = null;
  let unsubscribeProgress: (() => void) | null = null;
  let openToken = 0;
  let openInFlight = false;
  let startupStarted = false;
  let platformLoading: Promise<PlatformInfo | null> | null = null;
  const listeners = new Set<() => void>();

  function set(next: SettingsState): void {
    state = next;
    for (const listener of listeners) {
      listener();
    }
  }

  function patch(partial: Partial<SettingsState>): void {
    set({ ...state, ...partial });
  }

  function stopProgress(): void {
    const unsubscribe = unsubscribeProgress;
    unsubscribeProgress = null;
    unsubscribe?.();
  }

  function cancelDownload(): void {
    downloadToken += 1;
    const controller = downloadAbort;
    downloadAbort = null;
    controller?.abort();
    stopProgress();
    // 下载/弹窗上下文变化后，在途打开安装包的迟到结果不能再写回当前状态。
    openToken += 1;
    openInFlight = false;
  }

  async function ensurePlatform(): Promise<PlatformInfo | null> {
    if (state.platform !== null || deps.getPlatform === undefined) {
      return state.platform;
    }
    if (platformLoading === null) {
      const getPlatform = deps.getPlatform;
      platformLoading = (async () => {
        let found: PlatformInfo | null = null;
        try {
          const outcome = await getPlatform();
          if (
            outcome.ok &&
            outcome.data !== null &&
            typeof outcome.data.os === "string" &&
            typeof outcome.data.arch === "string"
          ) {
            found = {
              os: outcome.data.os,
              version: typeof outcome.data.version === "string" ? outcome.data.version : "",
              arch: outcome.data.arch,
            };
          }
        } catch {
          found = null;
        }
        if (found !== null) {
          patch({ platform: found });
        }
        return found;
      })().finally(() => {
        platformLoading = null;
      });
    }
    return await platformLoading;
  }

  async function check(): Promise<void> {
    if (
      state.update.status === "checking" ||
      state.repoUrl === "" ||
      state.download.status === "downloading"
    ) {
      return;
    }
    startupStarted = true;
    const token = ++updateToken;
    cancelDownload();
    patch({
      update: { status: "checking" },
      download: { status: "idle" },
      linkError: null,
      notice: null,
    });
    let platform = state.platform;
    if (platform === null && deps.getPlatform !== undefined) {
      platform = await ensurePlatform();
      if (token !== updateToken) {
        return;
      }
    }
    let result: UpdateCheckResult;
    try {
      const arch = platform?.arch ?? "";
      result =
        deps.checkUpdate === undefined
          ? await checkForUpdate({ repoUrl: state.repoUrl, arch })
          : await deps.checkUpdate(state.repoUrl, arch);
    } catch {
      result = { status: "failed" };
    }
    if (token !== updateToken) {
      return;
    }
    if (result.status === "latest") {
      patch({ update: { status: "latest" } });
    } else if (result.status === "available") {
      patch({
        update: {
          status: "available",
          version: result.version,
          url: result.url,
          installer: result.installer ?? null,
        },
      });
    } else {
      patch({ update: { status: "failed", message: UPDATE_FAILED_MESSAGE } });
    }
  }

  async function checkStartup(): Promise<void> {
    if (startupStarted || state.repoUrl === "") {
      return;
    }
    startupStarted = true;
    if (state.open) {
      return;
    }
    let platform = state.platform;
    if (platform === null && deps.getPlatform !== undefined) {
      platform = await ensurePlatform();
      if (state.open) {
        return;
      }
    }
    let result: UpdateCheckResult;
    try {
      const arch = platform?.arch ?? "";
      result =
        deps.checkUpdate === undefined
          ? await checkForUpdate({ repoUrl: state.repoUrl, arch })
          : await deps.checkUpdate(state.repoUrl, arch);
    } catch {
      return;
    }
    // 用户已打开设置（包括正在下载）时不把启动提示盖到弹窗上，也不改动弹窗状态。
    if (result.status !== "available" || state.open) {
      return;
    }
    patch({
      notice: {
        version: result.version,
        url: result.url,
        installer: result.installer ?? null,
      },
    });
  }

  function enter(tab: SettingsTab, update: UpdateState): void {
    updateToken += 1;
    cancelDownload();
    set({
      ...state,
      open: true,
      tab,
      update,
      download: { status: "idle" },
      linkError: null,
      notice: null,
    });
    void ensurePlatform();
  }

  async function startDownload(): Promise<void> {
    if (state.download.status === "downloading") {
      return;
    }
    const update = state.update;
    if (update.status !== "available" || update.installer === null) {
      return;
    }
    const installer = update.installer;
    const download = deps.downloadUpdate;
    if (download === undefined) {
      patch({ download: { status: "failed", message: messageOf(undefined) } });
      return;
    }

    cancelDownload();
    const token = downloadToken;
    const controller = new AbortController();
    downloadAbort = controller;
    if (deps.subscribeUpdateProgress !== undefined) {
      unsubscribeProgress = deps.subscribeUpdateProgress((progress) => {
        if (token !== downloadToken || state.download.status !== "downloading") {
          return;
        }
        const total =
          progress.total !== undefined && progress.total > 0
            ? progress.total
            : installer.size > 0
              ? installer.size
              : 0;
        patch({
          download: {
            status: "downloading",
            received:
              Number.isFinite(progress.received) && progress.received > 0
                ? progress.received
                : 0,
            total,
            source: progress.source,
          },
        });
      });
    }
    patch({
      download: {
        status: "downloading",
        received: 0,
        total: installer.size > 0 ? installer.size : 0,
        source: "",
      },
      linkError: null,
    });

    let outcome: Outcome<UpdateDownloadResult | null>;
    try {
      outcome = await download(
        {
          url: installer.url,
          fileName: installer.name,
          size: installer.size,
          version: update.version,
          sha256: installer.sha256,
        },
        controller.signal,
      );
    } catch {
      outcome = { ok: false, code: 0, message: messageOf(undefined) };
    }
    if (token !== downloadToken) {
      return;
    }
    downloadAbort = null;
    stopProgress();
    if (!outcome.ok) {
      patch({ download: { status: "failed", message: outcome.message } });
      return;
    }
    // 成功但无 data 是主动取消的中性结果：回到 idle，不显示失败/完成，也不保留可打开路径。
    if (outcome.data === null) {
      patch({ download: { status: "idle" } });
      return;
    }
    const result = outcome.data as Partial<UpdateDownloadResult> | null;
    if (
      result === null ||
      typeof result !== "object" ||
      typeof result.path !== "string" ||
      result.path.trim() === "" ||
      typeof result.fileName !== "string" ||
      result.fileName.trim() === ""
    ) {
      patch({ download: { status: "failed", message: messageOf(undefined) } });
      return;
    }
    patch({
      download: {
        status: "done",
        path: result.path,
        fileName: result.fileName,
      },
    });
  }

  async function openDownloadedInstaller(): Promise<void> {
    if (openInFlight || state.download.status !== "done") {
      return;
    }
    if (deps.openInstaller === undefined) {
      patch({ download: { status: "idle" }, linkError: messageOf(undefined) });
      return;
    }
    const token = openToken;
    openInFlight = true;
    let outcome: Outcome<unknown>;
    try {
      outcome = await deps.openInstaller();
    } catch {
      outcome = { ok: false, code: 0, message: messageOf(undefined) };
    }
    if (token !== openToken) {
      return;
    }
    openInFlight = false;
    if (!outcome.ok) {
      // 打开失败说明记录或文件已失效：清掉可打开入口，只保留内联错误。
      patch({ download: { status: "idle" }, linkError: outcome.message });
      return;
    }
    patch({ linkError: null });
  }

  return {
    get() {
      return state;
    },

    open() {
      if (state.open) {
        return;
      }
      enter("appearance", { status: "idle" });
    },

    close() {
      if (!state.open) {
        return;
      }
      updateToken += 1;
      cancelDownload();
      set({
        ...state,
        open: false,
        download: { status: "idle" },
        linkError: null,
        notice: null,
      });
    },

    setTab(tab) {
      if (state.tab === tab) {
        return;
      }
      set({ ...state, tab });
    },

    checkUpdate: check,
    checkStartupUpdate: checkStartup,
    dismissUpdateNotice() {
      if (state.notice !== null) {
        patch({ notice: null });
      }
    },
    openUpdateFromNotice() {
      const notice = state.notice;
      if (notice === null) {
        return;
      }
      enter("about", { status: "available", ...notice });
    },
    downloadUpdate: startDownload,
    openInstaller: openDownloadedInstaller,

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

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
