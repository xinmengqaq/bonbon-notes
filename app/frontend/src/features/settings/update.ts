/*
 * 关于页的版本号、仓库地址与手动检查更新。
 *
 * APP_VERSION 与 app/backend/mygo.config.ts 的 version 保持一致：打包版本以 mygo.config.ts 为准，
 * 页面显示读这里；升版本时两处一起改（见 docs/项目结构.md S7）。
 * GITHUB_REPO_URL 是唯一配置点：填好后仓库链接、检查更新和发布页同时启用；留空时都不出现死链。
 */

import type { PlatformInfo } from "../../shared/types.ts";

export const APP_VERSION = "0.1.7";

export const GITHUB_REPO_URL = "https://github.com/xinmengqaq/bonbon-notes";

export const UPDATE_FAILED_MESSAGE = "检查更新失败，请稍后再试";

/** 进入主界面后稍等再静默检查，避免和启动加载抢时间。 */
export const STARTUP_CHECK_DELAY_MS = 1200;

/** 右上角更新提示的自动收起时长；悬停或聚焦时由组件暂停。 */
export const UPDATE_NOTICE_DURATION_MS = 10000;

const UPDATE_TIMEOUT_MS = 8000;

/** 匹配到的安装包；url 是 GitHub Release 的资产直链，由后端校验后下载。 */
export interface InstallerDownload {
  name: string;
  url: string;
  size: number;
  /** 官方资产摘要，规范成 sha256:<64 位小写 hex>；缺失或非法时为空串，不因此丢弃安装包。 */
  sha256: string;
}

export type UpdateCheckResult =
  | { status: "latest" }
  | { status: "available"; version: string; url: string; installer: InstallerDownload | null }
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
  /** 当前运行架构（如 amd64 / arm64）；用来从 release 资产里挑对应安装包。 */
  arch?: string;
  fetch?: FetchLike;
  timeoutMs?: number;
}

interface ParsedVersion {
  core: [number, number, number];
  prerelease: string[];
  build: string[];
}

/** 解析语义化版本 X.Y.Z[-pre][+build]；允许前缀 v/V，数字段不许前导零，非法返回 null。 */
export function parseVersion(raw: string): ParsedVersion | null {
  const trimmed = raw.trim();
  const body = /^[vV]/.test(trimmed) ? trimmed.slice(1) : trimmed;
  const match =
    /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
      body,
    );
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
  const build = match[5] === undefined ? [] : match[5].split(".");
  return { core: [major, minor, patch], prerelease, build };
}

/** 规范成可显示/比较的 X.Y.Z[-pre][+build]；保留合法 build，非法返回 null。 */
export function normalizeVersion(raw: string): string | null {
  const parsed = parseVersion(raw);
  if (parsed === null) {
    return null;
  }
  const [major, minor, patch] = parsed.core;
  let normalized = `${major}.${minor}.${patch}`;
  if (parsed.prerelease.length > 0) {
    normalized += `-${parsed.prerelease.join(".")}`;
  }
  if (parsed.build.length > 0) {
    normalized += `+${parsed.build.join(".")}`;
  }
  return normalized;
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

/** 安装包命名与 scripts/release.sh 保持一致：tangzhi-setup-<版本>-<架构>.exe。 */
export function installerName(version: string, arch: string): string {
  return `tangzhi-setup-${version}-${arch}.exe`;
}

function isReleaseAssetUrl(raw: string, fileName: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (
    url.protocol !== "https:" ||
    url.hostname.toLowerCase() !== "github.com" ||
    url.username !== "" ||
    url.password !== "" ||
    url.port !== "" ||
    url.search !== "" ||
    url.hash !== ""
  ) {
    return false;
  }
  const segments = url.pathname.replace(/^\/+/, "").split("/");
  if (segments.length !== 6 || segments.some((segment) => segment === "")) {
    return false;
  }
  return segments[2] === "releases" && segments[3] === "download" && segments[5] === fileName;
}

/** 资产 digest 只接受 sha256:<64hex> 或 64 位 hex；合法时规范化，其余一律为空串。 */
function normalizeDigest(raw: unknown): string {
  if (typeof raw !== "string") {
    return "";
  }
  const trimmed = raw.trim();
  const hex = trimmed.startsWith("sha256:") ? trimmed.slice("sha256:".length) : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    return "";
  }
  return `sha256:${hex.toLowerCase()}`;
}

function installerFromRelease(
  data: unknown,
  version: string,
  arch: string,
): InstallerDownload | null {
  if (arch === "" || !/^[a-z0-9]+$/.test(arch) || data === null || typeof data !== "object") {
    return null;
  }
  const assets = (data as { assets?: unknown }).assets;
  if (!Array.isArray(assets)) {
    return null;
  }
  const expected = installerName(version, arch);
  for (const raw of assets) {
    if (raw === null || typeof raw !== "object") {
      continue;
    }
    const asset = raw as {
      name?: unknown;
      browser_download_url?: unknown;
      size?: unknown;
      digest?: unknown;
    };
    if (asset.name !== expected) {
      continue;
    }
    const url =
      typeof asset.browser_download_url === "string"
        ? asset.browser_download_url.trim()
        : "";
    if (!isReleaseAssetUrl(url, expected)) {
      return null;
    }
    const size =
      typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size >= 0
        ? asset.size
        : 0;
    return { name: expected, url, size, sha256: normalizeDigest(asset.digest) };
  }
  return null;
}

/** 关于页显示的当前系统：Windows 11 (x64) · 10.0.26200；缺少字段时省略。 */
export function formatPlatform(platform: PlatformInfo): string {
  const name = platform.os.trim();
  const arch =
    platform.arch === "amd64"
      ? "x64"
      : platform.arch === "arm64"
        ? "ARM64"
        : platform.arch.trim();
  const version = platform.version.trim();
  const base = arch === "" ? name : name === "" ? arch : `${name} (${arch})`;
  return version === "" ? base : base === "" ? version : `${base} · ${version}`;
}

/** 下载百分比（0–100）；总大小未知时返回 0，进度条改用不确定态。 */
export function downloadPercent(received: number, total: number): number {
  if (!Number.isFinite(received) || !Number.isFinite(total) || total <= 0) {
    return 0;
  }
  const percent = Math.round((Math.max(0, received) / total) * 100);
  return Math.max(0, Math.min(100, percent));
}

/**
 * 手动检查 GitHub latest release：只认 GitHub 仓库地址；超时、网络错误、
 * 非 2xx（含限流）、坏 JSON 或无法比较的 tag 一律降级为 failed，不抛异常。
 */
export async function checkForUpdate(options: CheckUpdateOptions = {}): Promise<UpdateCheckResult> {
  const repoUrl = options.repoUrl ?? GITHUB_REPO_URL;
  const currentVersion = options.currentVersion ?? APP_VERSION;
  const arch = options.arch ?? "";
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
        return {
          status: "available",
          version: latest,
          url: releasePageUrl(ref, trimmed),
          installer: installerFromRelease(data, latest, arch),
        };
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
