/*
 * 关于页的版本号、仓库地址与手动检查更新。
 *
 * APP_VERSION 与 app/backend/mygo.config.ts 的 version 保持一致：打包版本以 mygo.config.ts 为准，
 * 页面显示读这里；升版本时两处一起改（见 docs/项目结构.md S7）。
 * GITHUB_REPO_URL 是唯一配置点：填好后仓库链接、检查更新和发布页同时启用；留空时都不出现死链。
 */

export const APP_VERSION = "0.1.0";

export const GITHUB_REPO_URL = "https://github.com/xinmengqaq/bonbon-notes";

export const UPDATE_FAILED_MESSAGE = "检查更新失败，请稍后再试";

const UPDATE_TIMEOUT_MS = 8000;

export type UpdateCheckResult =
  | { status: "latest" }
  | { status: "available"; version: string; url: string }
  | { status: "failed" };

export interface FetchResponse {
  ok: boolean;
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<FetchResponse>;

export interface CheckUpdateOptions {
  currentVersion?: string;
  repoUrl?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[];
}

/** 解析语义化版本 X.Y.Z[-pre][+build]；允许前缀 v/V；非法返回 null。 */
export function parseVersion(raw: string): ParsedVersion | null {
  const trimmed = raw.trim();
  const body = /^[vV]/.test(trimmed) ? trimmed.slice(1) : trimmed;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(body);
  if (match === null) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] === undefined ? [] : match[4].split(".");
  if (prerelease.some((part) => part === "")) {
    return null;
  }
  return { core: [major, minor, patch], prerelease };
}

/** 规范成可显示/比较的 X.Y.Z[-pre]；非法返回 null。 */
export function normalizeVersion(raw: string): string | null {
  const parsed = parseVersion(raw);
  if (parsed === null) {
    return null;
  }
  const [major, minor, patch] = parsed.core;
  const base = `${major}.${minor}.${patch}`;
  return parsed.prerelease.length === 0 ? base : `${base}-${parsed.prerelease.join(".")}`;
}

function comparePrerelease(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) {
    return 0;
  }
  // 没有预发布标识的正式版高于任何预发布版。
  if (left.length === 0) {
    return 1;
  }
  if (right.length === 0) {
    return -1;
  }
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const a = left[i]!;
    const b = right[i]!;
    if (a === b) {
      continue;
    }
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      return Number(a) < Number(b) ? -1 : 1;
    }
    if (aNumeric !== bNumeric) {
      return aNumeric ? -1 : 1;
    }
    return a < b ? -1 : 1;
  }
  return left.length === right.length ? 0 : left.length < right.length ? -1 : 1;
}

/** 返回 -1 / 0 / 1（left 小于 / 等于 / 大于 right）；任一版本非法返回 null。 */
export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a === null || b === null) {
    return null;
  }
  for (let i = 0; i < 3; i += 1) {
    const diff = a.core[i]! - b.core[i]!;
    if (diff !== 0) {
      return diff < 0 ? -1 : 1;
    }
  }
  return comparePrerelease(a.prerelease, b.prerelease);
}

interface RepoRef {
  owner: string;
  repo: string;
}

function parseRepo(repoUrl: string): RepoRef | null {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    return null;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== ""
  ) {
    return null;
  }
  const segments = url.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  if (segments.length !== 2) {
    return null;
  }
  const owner = segments[0]!;
  const rawRepo = segments[1]!;
  const repo = rawRepo.endsWith(".git") ? rawRepo.slice(0, -4) : rawRepo;
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return null;
  }
  return { owner, repo };
}

function releasePageUrl(ref: RepoRef, tag: string): string {
  return `https://github.com/${ref.owner}/${ref.repo}/releases/tag/${encodeURIComponent(tag)}`;
}

/**
 * 手动检查 GitHub latest release：只认 GitHub 仓库地址；超时、网络错误、
 * 非 2xx（含限流）、坏 JSON 或无法比较的 tag 一律降级为 failed，不抛异常。
 */
export async function checkForUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const repoUrl = options.repoUrl ?? GITHUB_REPO_URL;
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const timeoutMs = options.timeoutMs ?? UPDATE_TIMEOUT_MS;
  const doFetch = (options.fetch ?? globalThis.fetch) as unknown as FetchLike | undefined;
  const ref = parseRepo(repoUrl);
  const current = normalizeVersion(currentVersion);
  if (ref === null || current === null || doFetch === undefined) {
    return { status: "failed" };
  }

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<UpdateCheckResult>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve({ status: "failed" });
    }, timeoutMs);
  });

  const task = (async (): Promise<UpdateCheckResult> => {
    try {
      const response = await doFetch(
        `https://api.github.com/repos/${ref.owner}/${ref.repo}/releases/latest`,
        {
          headers: { Accept: "application/vnd.github+json" },
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        return { status: "failed" };
      }
      const data: unknown = await response.json();
      if (data === null || typeof data !== "object" || Array.isArray(data)) {
        return { status: "failed" };
      }
      const tag = (data as { tag_name?: unknown }).tag_name;
      if (typeof tag !== "string" || tag.trim() === "") {
        return { status: "failed" };
      }
      const trimmed = tag.trim();
      const latest = normalizeVersion(trimmed);
      if (latest === null) {
        return { status: "failed" };
      }
      const order = compareVersions(latest, current);
      if (order === null) {
        return { status: "failed" };
      }
      if (order > 0) {
        return { status: "available", version: latest, url: releasePageUrl(ref, trimmed) };
      }
      return { status: "latest" };
    } catch {
      return { status: "failed" };
    }
  })();

  try {
    return await Promise.race([task, timeout]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
