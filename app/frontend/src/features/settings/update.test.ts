import assert from "node:assert/strict";
import { test } from "node:test";
import {
  APP_VERSION,
  checkForUpdate,
  compareVersions,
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
  assert.equal(normalizeVersion("1.2.3-beta.2+build.5"), "1.2.3-beta.2");
  assert.equal(normalizeVersion("1.2"), null);
  assert.equal(normalizeVersion("abc"), null);
  assert.equal(normalizeVersion("1.2.3.4"), null);
  assert.equal(parseVersion("1.2.3-"), null);
  assert.equal(parseVersion("1.2.3-beta..1"), null);

  assert.equal(compareVersions("0.1.0", "0.1.0"), 0);
  assert.equal(compareVersions("v0.2.0", "0.1.0"), 1);
  assert.equal(compareVersions("0.1.1", "0.2.0"), -1);
  assert.equal(compareVersions("0.2.0", "0.2.0-beta.1"), 1);
  assert.equal(compareVersions("0.2.0-beta.2", "0.2.0-beta.1"), 1);
  assert.equal(compareVersions("0.2.0-beta.1", "0.2.0-beta.2"), -1);
  assert.equal(compareVersions("0.2.0-beta", "0.2.0-alpha"), 1);
  assert.equal(compareVersions("0.2.0-beta.1", "0.2.0-beta"), 1);
  assert.equal(compareVersions("0.2.0-1", "0.2.0-alpha"), -1);
  assert.equal(compareVersions("bad", "0.1.0"), null);
  assert.equal(APP_VERSION, "0.1.0");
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
  });
  assert.equal(seenUrl, "https://api.github.com/repos/acme/tangzhi/releases/latest");
  assert.equal(seenAccept, "application/vnd.github+json");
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
