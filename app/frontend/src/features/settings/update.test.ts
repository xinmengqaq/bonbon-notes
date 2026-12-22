import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_VERSION,
  checkForUpdate,
  compareVersions,
  downloadPercent,
  formatPlatform,
  installerName,
  normalizeVersion,
  parseVersion,
  type FetchLike,
  type FetchResponse,
} from "./update.ts";

function reply(ok: boolean, data?: unknown, failJson = false): FetchResponse {
  return {
    ok,
    async json() {
      if (failJson) {
        throw new Error("bad json");
      }
      return data;
    },
  };
}

const REPO = "https://github.com/acme/tangzhi";

test("版本解析与比较：v 前缀、大小版本、预发布与非法输入", () => {
  assert.equal(normalizeVersion("v0.2.0"), "0.2.0");
  assert.equal(normalizeVersion(" 0.1.0 "), "0.1.0");
  assert.equal(normalizeVersion("1.2.3-beta.2+build.5"), "1.2.3-beta.2+build.5");
  assert.equal(normalizeVersion("v1.2.3+build.5"), "1.2.3+build.5");
  assert.equal(normalizeVersion("1.2.3-01"), "1.2.3-01");
  assert.equal(normalizeVersion("1.2"), null);
  assert.equal(normalizeVersion("abc"), null);
  assert.equal(normalizeVersion("1.2.3.4"), null);
  for (const invalid of [
    "01.2.3",
    "1.02.3",
    "1.2.03",
    "1.2.3-",
    "1.2.3+",
    "1.2.3-beta+",
    "1.2.3-+build",
    "1.2.3-beta..1",
    "1.2.3+build..5",
    "1.2.3-beta_1",
    "1.2.3+build_1",
    "1.2.3+build/5",
    "v.1.2.3",
  ]) {
    assert.equal(parseVersion(invalid), null, invalid);
    assert.equal(normalizeVersion(invalid), null, invalid);
  }

  assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
  assert.equal(compareVersions("v0.2.0", "0.1.0"), 1);
  assert.equal(compareVersions("0.1.1", "0.2.0"), -1);
  assert.equal(compareVersions("0.2.0", "0.2.0-beta.1"), 1);
  assert.equal(compareVersions("0.2.0-beta.2", "0.2.0-beta.1"), 1);
  assert.equal(compareVersions("0.2.0-beta.1", "0.2.0-beta.2"), -1);
  assert.equal(compareVersions("0.2.0-beta", "0.2.0-alpha"), 1);
  assert.equal(compareVersions("0.2.0-beta.1", "0.2.0-beta"), 1);
  assert.equal(compareVersions("0.2.0-1", "0.2.0-alpha"), -1);
  assert.equal(compareVersions("1.2.3+build.1", "1.2.3+build.2"), 0);
  assert.equal(compareVersions("1.2.3-beta.1+exp", "1.2.3-beta.1+exp.2"), 0);
  assert.equal(compareVersions("1.2.3+build", "1.2.4"), -1);
  assert.equal(compareVersions("bad", "0.1.0"), null);
  assert.equal(APP_VERSION, "0.1.4");
});

test("仓库地址为空或不合法时直接失败，不发请求", async () => {
  let calls = 0;
  const fetch: FetchLike = async () => {
    calls += 1;
    return reply(true, { tag_name: "v0.2.0" });
  };
  for (const repoUrl of [
    "",
    "   ",
    "https://gitlab.com/acme/tangzhi",
    "http://github.com/acme/tangzhi",
    "https://github.com/acme",
    "https://github.com/acme/tangzhi/extra",
    "https://user@github.com/acme/tangzhi",
    "not a url",
  ]) {
    assert.deepEqual(await checkForUpdate({ repoUrl, fetch }), { status: "failed" });
  }
  assert.equal(calls, 0);
});

test("发现新版本：请求 latest release，规范化版本与发布页地址", async () => {
  let seenUrl = "";
  let seenAccept = "";
  const fetch: FetchLike = async (url, init) => {
    seenUrl = url;
    seenAccept = init.headers.Accept ?? "";
    return reply(true, { tag_name: "v0.2.0" });
  };

  const result = await checkForUpdate({
    repoUrl: `${REPO}/`,
    currentVersion: "0.1.0",
    fetch,
  });

  assert.deepEqual(result, {
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: null,
  });
  assert.equal(seenUrl, "https://api.github.com/repos/acme/tangzhi/releases/latest");
  assert.equal(seenAccept, "application/vnd.github+json");
});

test("按当前架构从 release 资产中匹配安装包，缺失时不伪造下载地址", async () => {
  const armUrl = "https://github.com/acme/tangzhi/releases/download/v0.2.0/tangzhi-setup-0.2.0-arm64.exe";
  const release = {
    tag_name: "v0.2.0",
    assets: [
      {
        name: "tangzhi-setup-0.2.0-amd64.exe",
        browser_download_url:
          "https://github.com/acme/tangzhi/releases/download/v0.2.0/tangzhi-setup-0.2.0-amd64.exe",
        size: 100,
      },
      { name: "tangzhi-setup-0.2.0-arm64.exe", browser_download_url: armUrl, size: 200 },
      { name: "tangzhi-0.2.0-arm64.exe", browser_download_url: "https://example.invalid/a", size: 1 },
    ],
  };
  const matched = await checkForUpdate({
    repoUrl: REPO,
    currentVersion: "0.1.0",
    arch: "arm64",
    fetch: async () => reply(true, release),
  });
  assert.deepEqual(matched, {
    status: "available",
    version: "0.2.0",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
    installer: { name: "tangzhi-setup-0.2.0-arm64.exe", url: armUrl, size: 200, sha256: "" },
  });

  const missing: unknown[] = [
    { tag_name: "v0.2.0" },
    { tag_name: "v0.2.0", assets: "bad" },
    {
      tag_name: "v0.2.0",
      assets: [{ name: "tangzhi-setup-0.2.0-amd64.exe", browser_download_url: "", size: 1 }],
    },
    {
      tag_name: "v0.2.0",
      assets: [{ name: "tangzhi-setup-0.2.0-amd64.exe", browser_download_url: "x", size: -1 }],
    },
    {
      tag_name: "v0.2.0",
      assets: [
        {
          name: "tangzhi-setup-0.2.0-amd64.exe",
          browser_download_url:
            "https://github.com/acme/tangzhi/releases/download/v0.2.0/tangzhi-setup-0.2.0-arm64.exe",
          size: 1,
        },
      ],
    },
  ];
  for (const data of missing) {
    const result = await checkForUpdate({
      repoUrl: REPO,
      currentVersion: "0.1.0",
      arch: "amd64",
      fetch: async () => reply(true, data),
    });
    assert.deepEqual(result, {
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: null,
    });
  }
  assert.equal(installerName("0.2.0", "amd64"), "tangzhi-setup-0.2.0-amd64.exe");
});

test("release 带 build 元数据时保留版本并用于匹配安装包资产", async () => {
  const url =
    "https://github.com/acme/tangzhi/releases/download/v0.2.0+build.5/tangzhi-setup-0.2.0+build.5-amd64.exe";
  const result = await checkForUpdate({
    repoUrl: REPO,
    currentVersion: "0.1.0",
    arch: "amd64",
    fetch: async () =>
      reply(true, {
        tag_name: "v0.2.0+build.5",
        assets: [
          {
            name: "tangzhi-setup-0.2.0+build.5-amd64.exe",
            browser_download_url: url,
            size: 120,
            digest: `sha256:${"b".repeat(64)}`,
          },
        ],
      }),
  });
  assert.deepEqual(result, {
    status: "available",
    version: "0.2.0+build.5",
    url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0%2Bbuild.5",
    installer: {
      name: "tangzhi-setup-0.2.0+build.5-amd64.exe",
      url,
      size: 120,
      sha256: `sha256:${"b".repeat(64)}`,
    },
  });
});

test("资产 digest 规范成 sha256:<64 位小写 hex>；缺失、非字符串或非法时留空但仍保留安装包", async () => {
  const hex = "0123456789abcdef".repeat(4);
  const upper = hex.toUpperCase();
  const url =
    "https://github.com/acme/tangzhi/releases/download/v0.2.0/tangzhi-setup-0.2.0-amd64.exe";
  const cases: { digest?: unknown; expected: string }[] = [
    { digest: `sha256:${hex}`, expected: `sha256:${hex}` },
    { digest: `sha256:${upper}`, expected: `sha256:${hex}` },
    { digest: hex, expected: `sha256:${hex}` },
    { digest: upper, expected: `sha256:${hex}` },
    { expected: "" },
    { digest: null, expected: "" },
    { digest: 123, expected: "" },
    { digest: { sha256: hex }, expected: "" },
    { digest: "", expected: "" },
    { digest: `sha256:${hex.slice(0, 63)}`, expected: "" },
    { digest: `sha256:${hex}0`, expected: "" },
    { digest: `md5:${hex}`, expected: "" },
    { digest: `sha256:${"g".repeat(64)}`, expected: "" },
  ];
  for (const item of cases) {
    const asset: Record<string, unknown> = {
      name: "tangzhi-setup-0.2.0-amd64.exe",
      browser_download_url: url,
      size: 100,
    };
    if ("digest" in item) {
      asset.digest = item.digest;
    }
    const result = await checkForUpdate({
      repoUrl: REPO,
      currentVersion: "0.1.0",
      arch: "amd64",
      fetch: async () => reply(true, { tag_name: "v0.2.0", assets: [asset] }),
    });
    assert.deepEqual(result, {
      status: "available",
      version: "0.2.0",
      url: "https://github.com/acme/tangzhi/releases/tag/v0.2.0",
      installer: {
        name: "tangzhi-setup-0.2.0-amd64.exe",
        url,
        size: 100,
        sha256: item.expected,
      },
    });
  }
});

test("系统版本显示与下载百分比在边界输入下安全", () => {
  assert.equal(
    formatPlatform({ os: "Windows 11", version: "10.0.26200", arch: "amd64" }),
    "Windows 11 (x64) · 10.0.26200",
  );
  assert.equal(formatPlatform({ os: "Windows 10", version: "", arch: "arm64" }), "Windows 10 (ARM64)");
  assert.equal(formatPlatform({ os: "Linux", version: "6.1.0", arch: "riscv64" }), "Linux (riscv64) · 6.1.0");
  assert.equal(formatPlatform({ os: "", version: "", arch: "" }), "");

  assert.equal(downloadPercent(0, 100), 0);
  assert.equal(downloadPercent(42.6, 100), 43);
  assert.equal(downloadPercent(150, 100), 100);
  assert.equal(downloadPercent(10, 0), 0);
  assert.equal(downloadPercent(-5, 100), 0);
  assert.equal(downloadPercent(10, Number.NaN), 0);
});

test("同版本或更旧版本算已是最新", async () => {
  for (const tag_name of ["v0.1.0", "0.1.0", "v0.0.9"]) {
    const result = await checkForUpdate({
      repoUrl: REPO,
      currentVersion: "0.1.0",
      fetch: async () => reply(true, { tag_name }),
    });
    assert.deepEqual(result, { status: "latest" });
  }
});

test("预发布版本比较方向的检查更新结果", async () => {
  const newer = await checkForUpdate({
    repoUrl: REPO,
    currentVersion: "0.2.0-beta.1",
    fetch: async () => reply(true, { tag_name: "v0.2.0" }),
  });
  assert.equal(newer.status, "available");

  const older = await checkForUpdate({
    repoUrl: REPO,
    currentVersion: "0.2.0",
    fetch: async () => reply(true, { tag_name: "v0.2.0-beta.1" }),
  });
  assert.deepEqual(older, { status: "latest" });
});

test("限流/网络错误/坏响应/无法比较的 tag 都降级为失败", async () => {
  const cases: FetchLike[] = [
    async () => reply(false, { message: "rate limit" }),
    async () => reply(false),
    async () => {
      throw new Error("network down");
    },
    async () => reply(true, undefined, true),
    async () => reply(true, null),
    async () => reply(true, []),
    async () => reply(true, {}),
    async () => reply(true, { tag_name: 123 }),
    async () => reply(true, { tag_name: "" }),
    async () => reply(true, { tag_name: "release-0.2.0" }),
  ];
  for (const fetch of cases) {
    assert.deepEqual(await checkForUpdate({ repoUrl: REPO, fetch }), { status: "failed" });
  }
});

test("超时会中止请求并降级为失败", async () => {
  let signal: AbortSignal | undefined;
  const fetch: FetchLike = async (_url, init) => {
    signal = init.signal;
    return await new Promise<FetchResponse>(() => {});
  };

  const result = await checkForUpdate({ repoUrl: REPO, fetch, timeoutMs: 15 });

  assert.deepEqual(result, { status: "failed" });
  assert.equal(signal?.aborted, true);
});
