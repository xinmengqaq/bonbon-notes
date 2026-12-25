import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type {
  PlatformInfo,
  UpdateDownloadResult,
  UpdateProgress,
} from "../../shared/types.ts";
import type { InstallerDownload, UpdateCheckResult } from "./update.ts";
import { UPDATE_FAILED_MESSAGE } from "./update.ts";
import { createSettingsStore } from "./store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("打开固定回到外观页并清空临时错误", () => {
  const store = createSettingsStore({ repoUrl: "" });
  assert.equal(store.get().open, false);
  assert.equal(store.get().tab, "appearance");

  store.open();
  store.setTab("about");
  assert.equal(store.get().open, true);
  assert.equal(store.get().tab, "about");

  store.close();
  assert.equal(store.get().open, false);

  store.open();
  assert.equal(store.get().tab, "appearance");
});

test("仓库为空时检查更新不可用，不发请求也不自动检查", async () => {
  let calls = 0;
  const store = createSettingsStore({
    repoUrl: "",
    checkUpdate: async () => {
      calls += 1;
      return { status: "latest" };
    },
  });

  store.open();
  assert.equal(calls, 0);
  await store.checkUpdate();
  assert.equal(calls, 0);
  assert.deepEqual(store.get().update, { status: "idle" });
});

test("手动检查更新：检查中、已是最新、发现新版本与失败文案", async () => {
  let gate = deferred<UpdateCheckResult>();
  let calls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: () => {
      calls += 1;
      return gate.promise;
    },
  });
  store.open();

  const first = store.checkUpdate();
  assert.deepEqual(store.get().update, { status: "checking" });
  const again = store.checkUpdate();
  assert.equal(calls, 1);

  gate.resolve({ status: "latest" });
  await Promise.all([first, again]);
  assert.deepEqual(store.get().update, { status: "latest" });

  gate = deferred<UpdateCheckResult>();
  const second = store.checkUpdate();
  gate.resolve({
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: null,
  });
  await second;
  assert.deepEqual(store.get().update, {
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: null,
  });

  gate = deferred<UpdateCheckResult>();
  const third = store.checkUpdate();
  gate.resolve({ status: "failed" });
  await third;
  assert.deepEqual(store.get().update, {
    status: "failed",
    message: UPDATE_FAILED_MESSAGE,
  });
});

test("检查更新抛错也降级为同一句失败文案；关闭后迟到结果被忽略", async () => {
  const gate = deferred<UpdateCheckResult>();
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: () => gate.promise,
  });
  store.open();
  const pending = store.checkUpdate();
  store.close();
  gate.resolve({ status: "latest" });
  await pending;
  assert.deepEqual(store.get().update, { status: "checking" });

  store.open();
  assert.deepEqual(store.get().update, { status: "idle" });
  store.close();

  const throwing = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => {
      throw new Error("boom");
    },
  });
  throwing.open();
  await throwing.checkUpdate();
  assert.deepEqual(throwing.get().update, {
    status: "failed",
    message: UPDATE_FAILED_MESSAGE,
  });
});

test("打开外部链接失败在关于页显示后端文案，成功清掉错误", async () => {
  let next: Outcome<unknown> = { ok: false, code: 5003, message: "没能用浏览器打开这个链接" };
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    openExternal: async () => next,
  });
  store.open();

  await store.openExternal("https://github.com/acme/tangzhi");
  assert.equal(store.get().linkError, "没能用浏览器打开这个链接");

  next = { ok: true, data: null };
  await store.openExternal("https://github.com/acme/tangzhi");
  assert.equal(store.get().linkError, null);
});

const INSTALLER: InstallerDownload = {
  name: "tangzhi-setup-0.2.0-amd64.exe",
  url: "https://github.com/acme/tangzhi/releases/download/v0.2.0/tangzhi-setup-0.2.0-amd64.exe",
  size: 100,
  sha256: `sha256:${"a".repeat(64)}`,
};

const GENERIC_FAILURE_MESSAGE = "出了点问题，请稍后再试";

type DownloadInput = {
  url: string;
  fileName: string;
  size: number;
  version: string;
  sha256: string;
};

async function flushTasks(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

test("打开时检测系统版本，并把架构传给检查更新", async () => {
  const platform: PlatformInfo = { os: "Windows 11", version: "10.0.26200", arch: "amd64" };
  let gets = 0;
  let seenArch = "";
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => {
      gets += 1;
      return { ok: true, data: platform };
    },
    checkUpdate: async (_repoUrl, arch) => {
      seenArch = arch;
      return { status: "latest" };
    },
  });
  store.open();
  await flushTasks();
  assert.deepEqual(store.get().platform, platform);

  await store.checkUpdate();
  assert.equal(seenArch, "amd64");
  assert.equal(gets, 1);

  store.close();
  store.open();
  await flushTasks();
  assert.equal(gets, 1);
});

test("下载安装包：进度事件驱动进度、完成可打开安装包", async () => {
  const progressListeners: ((progress: UpdateProgress) => void)[] = [];
  let unsubscribed = 0;
  const gate = deferred<Outcome<UpdateDownloadResult | null>>();
  let seenInput: DownloadInput | null = null;
  let signal: AbortSignal | undefined;
  let openOutcome: Outcome<unknown> = { ok: true, data: null };
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    subscribeUpdateProgress: (fn) => {
      progressListeners.push(fn);
      return () => {
        unsubscribed += 1;
      };
    },
    downloadUpdate: (input, abortSignal) => {
      seenInput = input;
      signal = abortSignal;
      return gate.promise;
    },
    openInstaller: async () => openOutcome,
  });
  store.open();
  await store.checkUpdate();

  const pending = store.downloadUpdate();
  assert.deepEqual(store.get().download, {
    status: "downloading",
    received: 0,
    total: 100,
    source: "",
  });
  progressListeners[0]?.({ received: 40, total: 100, source: "mirror" });
  assert.deepEqual(store.get().download, {
    status: "downloading",
    received: 40,
    total: 100,
    source: "mirror",
  });
  await store.downloadUpdate();
  gate.resolve({
    ok: true,
    data: { path: "C:\\Downloads\\tangzhi-setup-0.2.0-amd64.exe", fileName: INSTALLER.name },
  });
  await pending;
  assert.deepEqual(store.get().download, {
    status: "done",
    path: "C:\\Downloads\\tangzhi-setup-0.2.0-amd64.exe",
    fileName: INSTALLER.name,
  });
  assert.deepEqual(seenInput, {
    url: INSTALLER.url,
    fileName: INSTALLER.name,
    size: 100,
    version: "0.2.0",
    sha256: INSTALLER.sha256,
  });
  assert.equal(signal?.aborted, false);
  assert.equal(unsubscribed, 1);

  await store.openInstaller();
  assert.equal(store.get().linkError, null);
  openOutcome = { ok: false, code: 5005, message: "没能打开下载的安装包" };
  await store.openInstaller();
  assert.equal(store.get().linkError, "没能打开下载的安装包");
});

test("下载失败显示后端文案；关闭设置会中止下载并忽略迟到结果", async () => {
  let gate = deferred<Outcome<UpdateDownloadResult | null>>();
  let aborted = false;
  let unsubscribed = 0;
  const progressListeners: ((progress: UpdateProgress) => void)[] = [];
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    subscribeUpdateProgress: (fn) => {
      progressListeners.push(fn);
      return () => {
        unsubscribed += 1;
      };
    },
    downloadUpdate: (_input, signal) => {
      signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return gate.promise;
    },
  });
  store.open();
  await store.checkUpdate();

  const failing = store.downloadUpdate();
  gate.resolve({ ok: false, code: 5004, message: "安装包没能下载完，检查网络后再试" });
  await failing;
  assert.deepEqual(store.get().download, {
    status: "failed",
    message: "安装包没能下载完，检查网络后再试",
  });

  gate = deferred<Outcome<UpdateDownloadResult | null>>();
  const pending = store.downloadUpdate();
  progressListeners[progressListeners.length - 1]?.({
    received: 10,
    total: 100,
    source: "direct",
  });
  assert.deepEqual(store.get().download, {
    status: "downloading",
    received: 10,
    total: 100,
    source: "direct",
  });
  store.close();
  assert.equal(aborted, true);
  assert.deepEqual(store.get().download, { status: "idle" });
  gate.resolve({ ok: true, data: { path: "x", fileName: INSTALLER.name } });
  await pending;
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(unsubscribed, 2);
});

test("下载中不重复检查更新，下载完成前不打开安装包；关闭再打开清空下载状态", async () => {
  const downloadGate = deferred<Outcome<UpdateDownloadResult | null>>();
  let checks = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => {
      checks += 1;
      return {
        status: "available",
        version: "0.2.0",
        url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
        installer: INSTALLER,
      };
    },
    downloadUpdate: () => downloadGate.promise,
  });
  store.open();
  await store.checkUpdate();
  assert.equal(checks, 1);

  const pending = store.downloadUpdate();
  await store.checkUpdate();
  assert.equal(checks, 1);

  await store.openInstaller();
  assert.equal(store.get().linkError, null);
  downloadGate.resolve({ ok: true, data: { path: "x", fileName: INSTALLER.name } });
  await pending;
  assert.equal(store.get().download.status, "done");

  store.close();
  store.open();
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.deepEqual(store.get().update, { status: "idle" });
});

test("下载返回中性空结果时回到 idle：不显示失败/完成、不打开安装包，且可再次下载", async () => {
  const gates: ReturnType<typeof deferred<Outcome<UpdateDownloadResult | null>>>[] = [];
  const inputs: DownloadInput[] = [];
  const signals: AbortSignal[] = [];
  const progressListeners: ((progress: UpdateProgress) => void)[] = [];
  let unsubscribed = 0;
  let openCalls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    subscribeUpdateProgress: (fn) => {
      progressListeners.push(fn);
      return () => {
        unsubscribed += 1;
      };
    },
    downloadUpdate: (input, signal) => {
      inputs.push(input);
      signals.push(signal);
      const gate = deferred<Outcome<UpdateDownloadResult | null>>();
      gates.push(gate);
      return gate.promise;
    },
    openInstaller: async () => {
      openCalls += 1;
      return { ok: true, data: null };
    },
  });
  store.open();
  await store.checkUpdate();

  const first = store.downloadUpdate();
  assert.equal(store.get().download.status, "downloading");
  assert.equal(progressListeners.length, 1);
  progressListeners[0]?.({ received: 30, total: 100, source: "direct" });
  assert.equal(store.get().download.status, "downloading");
  gates[0]?.resolve({ ok: true, data: null });
  await first;

  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(store.get().linkError, null);
  assert.equal(unsubscribed, 1);
  await store.openInstaller();
  assert.equal(openCalls, 0);
  assert.equal(store.get().linkError, null);

  const second = store.downloadUpdate();
  assert.equal(store.get().download.status, "downloading");
  assert.deepEqual(inputs[1], {
    url: INSTALLER.url,
    fileName: INSTALLER.name,
    size: 100,
    version: "0.2.0",
    sha256: INSTALLER.sha256,
  });
  assert.equal(signals[1]?.aborted, false);
  gates[1]?.resolve({
    ok: true,
    data: { path: "C:/Downloads/tangzhi-setup-0.2.0-amd64.exe", fileName: INSTALLER.name },
  });
  await second;
  assert.deepEqual(store.get().download, {
    status: "done",
    path: "C:/Downloads/tangzhi-setup-0.2.0-amd64.exe",
    fileName: INSTALLER.name,
  });
});

test("成功回包 data 形状异常按通用失败处理，不伪造路径也不可打开", async () => {
  const gates: ReturnType<typeof deferred<Outcome<UpdateDownloadResult | null>>>[] = [];
  let openCalls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    downloadUpdate: () => {
      const gate = deferred<Outcome<UpdateDownloadResult | null>>();
      gates.push(gate);
      return gate.promise;
    },
    openInstaller: async () => {
      openCalls += 1;
      return { ok: true, data: null };
    },
  });
  store.open();
  await store.checkUpdate();

  const badShapes: unknown[] = [
    {},
    { path: "", fileName: INSTALLER.name },
    { path: "   ", fileName: INSTALLER.name },
    { path: "C:/Downloads/a.exe", fileName: "" },
    { path: 1, fileName: INSTALLER.name },
    { path: "C:/Downloads/a.exe", fileName: 2 },
    "C:/Downloads/a.exe",
  ];
  for (const data of badShapes) {
    const pending = store.downloadUpdate();
    assert.equal(store.get().download.status, "downloading");
    gates[gates.length - 1]?.resolve({
      ok: true,
      data: data as UpdateDownloadResult,
    });
    await pending;
    assert.deepEqual(store.get().download, {
      status: "failed",
      message: GENERIC_FAILURE_MESSAGE,
    });
    await store.openInstaller();
    assert.equal(openCalls, 0);
    assert.equal(store.get().linkError, null);
  }
});

test("关闭后迟到的中性回包不污染状态也不触发打开", async () => {
  const gate = deferred<Outcome<UpdateDownloadResult | null>>();
  let aborted = false;
  let openCalls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    downloadUpdate: (_input, signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return gate.promise;
    },
    openInstaller: async () => {
      openCalls += 1;
      return { ok: true, data: null };
    },
  });
  store.open();
  await store.checkUpdate();
  const pending = store.downloadUpdate();
  store.close();
  assert.equal(aborted, true);
  assert.deepEqual(store.get().download, { status: "idle" });
  gate.resolve({ ok: true, data: null });
  await pending;
  assert.deepEqual(store.get().download, { status: "idle" });
  await store.openInstaller();
  assert.equal(openCalls, 0);
  assert.equal(store.get().linkError, null);
});

test("取消或失败后下一次下载可启动，旧 done 路径不残留", async () => {
  const gates: ReturnType<typeof deferred<Outcome<UpdateDownloadResult | null>>>[] = [];
  let openCalls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    downloadUpdate: () => {
      const gate = deferred<Outcome<UpdateDownloadResult | null>>();
      gates.push(gate);
      return gate.promise;
    },
    openInstaller: async () => {
      openCalls += 1;
      return { ok: true, data: null };
    },
  });
  store.open();
  await store.checkUpdate();

  const first = store.downloadUpdate();
  gates[0]?.resolve({
    ok: true,
    data: { path: "C:/Downloads/old.exe", fileName: INSTALLER.name },
  });
  await first;
  assert.deepEqual(store.get().download, {
    status: "done",
    path: "C:/Downloads/old.exe",
    fileName: INSTALLER.name,
  });

  const second = store.downloadUpdate();
  assert.equal(store.get().download.status, "downloading");
  gates[1]?.resolve({ ok: false, code: 5004, message: "安装包没能下载完，检查网络后再试" });
  await second;
  assert.deepEqual(store.get().download, {
    status: "failed",
    message: "安装包没能下载完，检查网络后再试",
  });
  await store.openInstaller();
  assert.equal(openCalls, 0);

  const third = store.downloadUpdate();
  assert.equal(store.get().download.status, "downloading");
  gates[2]?.resolve({ ok: true, data: null });
  await third;
  assert.deepEqual(store.get().download, { status: "idle" });
  await store.openInstaller();
  assert.equal(openCalls, 0);

  const fourth = store.downloadUpdate();
  assert.equal(store.get().download.status, "downloading");
  gates[3]?.resolve({
    ok: true,
    data: { path: "C:/Downloads/new.exe", fileName: INSTALLER.name },
  });
  await fourth;
  assert.deepEqual(store.get().download, {
    status: "done",
    path: "C:/Downloads/new.exe",
    fileName: INSTALLER.name,
  });
  await store.openInstaller();
  assert.equal(openCalls, 1);
});

test("启动检查只运行一次，发现新版本才提示，查看直接进入关于页且不重查", async () => {
  const gate = deferred<UpdateCheckResult>();
  let calls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    getPlatform: async () => ({
      ok: true,
      data: { os: "Windows 11", version: "10.0.26200", arch: "amd64" },
    }),
    checkUpdate: async (_repoUrl, arch) => {
      calls += 1;
      assert.equal(arch, "amd64");
      return gate.promise;
    },
  });

  const first = store.checkStartupUpdate();
  const second = store.checkStartupUpdate();
  await flushTasks();
  assert.equal(calls, 1);
  assert.equal(store.get().notice, null);

  gate.resolve({
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: INSTALLER,
  });
  await Promise.all([first, second]);
  assert.deepEqual(store.get().notice, {
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: INSTALLER,
  });

  await store.checkStartupUpdate();
  assert.equal(calls, 1);
  store.openUpdateFromNotice();
  assert.equal(store.get().open, true);
  assert.equal(store.get().tab, "about");
  assert.equal(store.get().notice, null);
  assert.deepEqual(store.get().update, {
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: INSTALLER,
  });
  assert.equal(calls, 1);
});

test("启动检查失败、已是最新或抛错都不显示提示，手动检查会跳过启动检查", async () => {
  for (const result of [{ status: "latest" }, { status: "failed" }] as UpdateCheckResult[]) {
    const store = createSettingsStore({
      repoUrl: "https://github.com/acme/tangzhi",
      checkUpdate: async () => result,
    });
    await store.checkStartupUpdate();
    assert.equal(store.get().notice, null);
  }

  const throwing = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => {
      throw new Error("boom");
    },
  });
  await throwing.checkStartupUpdate();
  assert.equal(throwing.get().notice, null);

  let checks = 0;
  const manual = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => {
      checks += 1;
      return { status: "latest" };
    },
  });
  await manual.checkUpdate();
  await manual.checkStartupUpdate();
  assert.equal(checks, 1);
  assert.equal(manual.get().notice, null);
});

test("设置打开后启动检查不弹提示；打开设置会收起已有提示，关闭可手动收起", async () => {
  const gate = deferred<UpdateCheckResult>();
  const pendingStore = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: () => gate.promise,
  });
  const pending = pendingStore.checkStartupUpdate();
  pendingStore.open();
  gate.resolve({
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: null,
  });
  await pending;
  assert.equal(pendingStore.get().open, true);
  assert.equal(pendingStore.get().notice, null);
  assert.deepEqual(pendingStore.get().update, { status: "idle" });

  const shown = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: null,
    }),
  });
  await shown.checkStartupUpdate();
  assert.notEqual(shown.get().notice, null);
  shown.dismissUpdateNotice();
  assert.equal(shown.get().notice, null);

  await shown.checkStartupUpdate();
  assert.equal(shown.get().notice, null);
  const fresh = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: null,
    }),
  });
  await fresh.checkStartupUpdate();
  assert.notEqual(fresh.get().notice, null);
  fresh.open();
  assert.equal(fresh.get().notice, null);
});

test("打开安装包失败清掉 done 且不可重复打开；连续双击只调用一次", async () => {
  const openGate = deferred<Outcome<unknown>>();
  let openCalls = 0;
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    downloadUpdate: async () => ({
      ok: true,
      data: { path: "C:/Downloads/a.exe", fileName: INSTALLER.name },
    }),
    openInstaller: () => {
      openCalls += 1;
      return openGate.promise;
    },
  });
  store.open();
  await store.checkUpdate();
  await store.downloadUpdate();
  assert.equal(store.get().download.status, "done");

  const first = store.openInstaller();
  const second = store.openInstaller();
  assert.equal(openCalls, 1);
  openGate.resolve({ ok: false, code: 5005, message: "没能打开下载的安装包" });
  await Promise.all([first, second]);

  assert.equal(openCalls, 1);
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(store.get().linkError, "没能打开下载的安装包");

  await store.openInstaller();
  assert.equal(openCalls, 1);
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(store.get().linkError, "没能打开下载的安装包");
});

test("关闭设置后迟到的打开安装包失败结果不污染状态", async () => {
  const openGate = deferred<Outcome<unknown>>();
  const store = createSettingsStore({
    repoUrl: "https://github.com/acme/tangzhi",
    checkUpdate: async () => ({
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: INSTALLER,
    }),
    downloadUpdate: async () => ({
      ok: true,
      data: { path: "C:/Downloads/a.exe", fileName: INSTALLER.name },
    }),
    openInstaller: () => openGate.promise,
  });
  store.open();
  await store.checkUpdate();
  await store.downloadUpdate();
  assert.equal(store.get().download.status, "done");

  const opening = store.openInstaller();
  store.close();
  assert.equal(store.get().open, false);
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(store.get().linkError, null);

  openGate.resolve({ ok: false, code: 5005, message: "没能打开下载的安装包" });
  await opening;
  assert.equal(store.get().open, false);
  assert.deepEqual(store.get().download, { status: "idle" });
  assert.equal(store.get().linkError, null);
});
