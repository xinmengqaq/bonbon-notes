/*
 * 图片地址与正文之间的纯转换：显示时相对路径换协议地址，保存时换回相对路径。
 * 内部分支只认应用/旧库的四个媒体前缀（按库根解析）；其余相对引用按引用它的笔记目录解析。
 * 这里的扫描器只认图片 URL，跳过围栏代码块与行内代码，其余字符原样保留。
 */

/** 正文里的一个图片 URL；start/end 只包住 URL 本身，不含引号、括号或属性名。 */
export interface ImageUrl {
  url: string;
  start: number;
  end: number;
}

interface Range {
  start: number;
  end: number;
}

/** 带协议的地址、协议相对地址和站点根路径都不再拼前缀。 */
const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:|\/\/|\/)/i;

const WIN_PREFIX = "http://media.localhost/";
const OTHER_PREFIX = "media://localhost/";

/** 新布局把封面/插图收在 .bonbon-notes/，旧库的 covers/ 与 media/ 继续认；其余相对路径走外部轨。 */
const INTERNAL_DIRS = ["media/", "covers/", ".bonbon-notes/media/", ".bonbon-notes/covers/"];

/**
 * platformName 的取值跟着运行时走；浏览器检查站点没有真运行时，按 Windows 走。
 * platformName 不 import mygo-runtime 的 runtime()：mock 站点里会抛。
 */
function platformName(platform?: string): string {
  if (platform !== undefined) {
    return platform;
  }
  const host = globalThis as { mygo?: { platform?: unknown } };
  const value = host.mygo?.platform;
  return typeof value === "string" && value !== "" ? value : "win32";
}

function protocolPrefix(platform?: string): string {
  return platformName(platform) === "win32" ? WIN_PREFIX : OTHER_PREFIX;
}

function isInternalPath(path: string): boolean {
  return INTERNAL_DIRS.some((dir) => path.startsWith(dir));
}

/** 逐段编码一次；分隔符保持 /，查询串和片段由调用方另接。 */
function encodedMediaPath(path: string): string {
  return path
    .replaceAll("\\", "/")
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/** 已归一的库根相对路径转协议地址；显示转换与封面地址共用同一拼接。 */
function pathMediaUrl(relative: string, platform?: string): string {
  return protocolPrefix(platform) + encodedMediaPath(relative);
}

/**
 * 相对路径的图片地址换成页面能加载的协议地址；绝对地址原样返回。
 * 逐段编码，路径分隔符不能被编码成 %2F。
 */
export function mediaUrl(path: string, platform?: string): string {
  const slashed = path.replaceAll("\\", "/");
  if (slashed === "" || ABSOLUTE.test(slashed)) {
    return path;
  }
  let relative = slashed;
  while (relative.startsWith("./")) {
    relative = relative.slice(2);
  }
  if (relative === "") {
    return "";
  }
  return pathMediaUrl(relative, platform);
}

/** 按第一个 ?/# 把 URL 拆成路径与查询串/片段，避免把 URL 分隔符当文件名编码。 */
function splitSuffix(url: string): { path: string; suffix: string } {
  const index = url.search(/[?#]/);
  if (index < 0) {
    return { path: url, suffix: "" };
  }
  return { path: url.slice(0, index), suffix: url.slice(index) };
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** 已编码段解码一次；%2F 等编码分隔符不作为新路径分隔符拆开。 */
function decodePath(path: string): string[] {
  return path.split("/").map((segment) => {
    const decoded = decodeSegment(segment);
    return decoded.includes("/") || decoded.includes("\\") ? segment : decoded;
  });
}

/** 归一 . 与 ..；越过库根返回 null，由调用方保留原始引用。 */
function normalizeSegments(parts: string[], base: string[]): string[] | null {
  const out = [...base];
  for (const part of parts) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      if (out.length === 0) {
        return null;
      }
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

/** 引用这篇笔记的目录（相对库根的原始路径段）；文件名不参与解析。 */
function noteDirSegments(notePath: string): string[] {
  const parts = notePath.replaceAll("\\", "/").split("/");
  parts.pop();
  const out: string[] = [];
  for (const part of parts) {
    if (part === "" || part === ".") {
      continue;
    }
    if (part === "..") {
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out;
}

/**
 * 相对引用解析成库根相对路径：先去掉前导 ./，命中内部媒体前缀走库根（旧笔记兼容），
 * 其余按引用它的笔记目录解析。越出库根或空路径返回 null，保留原引用不动。
 */
function resolveReference(
  url: string,
  notePath: string,
): { libraryPath: string; suffix: string; external: boolean } | null {
  if (url === "" || ABSOLUTE.test(url)) {
    return null;
  }
  const { path, suffix } = splitSuffix(url);
  let slashed = path.replaceAll("\\", "/");
  while (slashed.startsWith("./")) {
    slashed = slashed.slice(2);
  }
  if (slashed === "") {
    return null;
  }
  if (isInternalPath(slashed)) {
    const segments = normalizeSegments(decodePath(slashed), []);
    if (segments === null || segments.length === 0) {
      return null;
    }
    return { libraryPath: segments.join("/"), suffix, external: false };
  }
  const segments = normalizeSegments(decodePath(slashed), noteDirSegments(notePath));
  if (segments === null || segments.length === 0) {
    return null;
  }
  return { libraryPath: segments.join("/"), suffix, external: true };
}

/** 页面显示用的图片地址；外部引用解析后换成库根相对路径再走同一协议前缀。 */
function displayedUrl(
  url: string,
  notePath: string,
  platform?: string,
  onExternal?: (displayUrl: string, original: string) => void,
): string {
  const resolved = resolveReference(url, notePath);
  if (resolved === null) {
    return url;
  }
  const next = pathMediaUrl(resolved.libraryPath, platform) + resolved.suffix;
  if (resolved.external) {
    onExternal?.(next, url);
  }
  return next;
}

/** 协议地址的路径与查询串/片段；不是两种媒体协议时返回 null。 */
function protocolParts(url: string): { path: string; suffix: string } | null {
  let rest: string | null = null;
  if (url.startsWith(WIN_PREFIX)) {
    rest = url.slice(WIN_PREFIX.length);
  } else if (url.startsWith(OTHER_PREFIX)) {
    rest = url.slice(OTHER_PREFIX.length);
  }
  if (rest === null) {
    return null;
  }
  const { path, suffix } = splitSuffix(rest);
  return { path: decodePath(path).join("/"), suffix };
}

/** 外部协议地址没有原引用映射时：按当前笔记目录算出编码安全的相对路径。 */
function relativeFromNote(notePath: string, libraryPath: string): string | null {
  // protocolParts 已经逐段解码一次，这里只拆段；再解码一次会把 %2520/%252E%252E 还原成空格/..
  const target = normalizeSegments(libraryPath.split("/"), []);
  if (target === null || target.length === 0) {
    return null;
  }
  const base = noteDirSegments(notePath);
  let common = 0;
  while (common < base.length && common < target.length && base[common] === target[common]) {
    common += 1;
  }
  const relative = [
    ...Array.from({ length: base.length - common }, () => ".."),
    ...target.slice(common),
  ];
  // 空格、中文、% 等逐段编码一次，保证结果放回 Markdown 目标时仍可再次解析。
  return relative.map((segment) => encodeURIComponent(segment)).join("/");
}

/** 协议地址换回磁盘引用；内部地址按库根相对路径，外部地址优先查原引用映射。 */
function diskUrl(
  url: string,
  notePath: string,
  originalOf?: (url: string) => string | undefined,
): string | null {
  const protocol = protocolParts(url);
  if (protocol === null) {
    return null;
  }
  const original = originalOf?.(url);
  if (original !== undefined) {
    return original;
  }
  if (isInternalPath(protocol.path)) {
    return protocol.path + protocol.suffix;
  }
  const relative = relativeFromNote(notePath, protocol.path);
  if (relative === null) {
    return protocol.path + protocol.suffix;
  }
  return relative + protocol.suffix;
}

function isCodeRange(ranges: Range[], index: number): boolean {
  for (const range of ranges) {
    if (index < range.start) {
      return false;
    }
    if (index < range.end) {
      return true;
    }
  }
  return false;
}

/** 围栏代码块：从 ``` / ~~~ 开头的那行到同字符、不短于它的收尾行。 */
function fencedRanges(body: string): Range[] {
  const ranges: Range[] = [];
  let open: { start: number; char: string; length: number } | null = null;
  let lineStart = 0;
  for (let i = 0; i <= body.length; i += 1) {
    if (i < body.length && body[i] !== "\n") {
      continue;
    }
    const line = body.slice(lineStart, i);
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open === null) {
      if (match !== null) {
        const fence = match[1]!;
        open = { start: lineStart, char: fence[0]!, length: fence.length };
      }
    } else if (
      match !== null &&
      match[1]![0] === open.char &&
      match[1]!.length >= open.length &&
      match[2]!.trim() === ""
    ) {
      ranges.push({ start: open.start, end: Math.min(i + 1, body.length) });
      open = null;
    }
    lineStart = i + 1;
    if (i === body.length) {
      break;
    }
  }
  if (open !== null) {
    ranges.push({ start: open.start, end: body.length });
  }
  return ranges;
}

/** 行内代码：成对的等长反引号串；空行会截断，没配上收尾的当普通文本。 */
function inlineCodeRanges(body: string, fenced: Range[]): Range[] {
  const ranges: Range[] = [];
  let i = 0;
  while (i < body.length) {
    const fence = fenced.find((range) => i >= range.start && i < range.end);
    if (fence !== undefined) {
      i = fence.end;
      continue;
    }
    if (body[i] !== "`") {
      i += 1;
      continue;
    }
    let length = 1;
    while (i + length < body.length && body[i + length] === "`") {
      length += 1;
    }
    let j = i + length;
    let close = -1;
    while (j < body.length) {
      if (body[j] === "\n") {
        let k = j + 1;
        while (k < body.length && (body[k] === " " || body[k] === "\t" || body[k] === "\r")) {
          k += 1;
        }
        if (k >= body.length || body[k] === "\n") {
          break;
        }
      }
      if (body[j] === "`") {
        let run = 1;
        while (j + run < body.length && body[j + run] === "`") {
          run += 1;
        }
        if (run === length) {
          close = j;
          break;
        }
        j += run;
        continue;
      }
      j += 1;
    }
    if (close < 0) {
      i += length;
      continue;
    }
    ranges.push({ start: i, end: close + length });
    i = close + length;
  }
  return ranges;
}

function codeRanges(body: string): Range[] {
  const fenced = fencedRanges(body);
  return [...fenced, ...inlineCodeRanges(body, fenced)].sort((a, b) => a.start - b.start);
}

function skipSpace(body: string, index: number): number {
  let i = index;
  while (i < body.length && /\s/.test(body[i]!)) {
    i += 1;
  }
  return i;
}

/** `![alt](url "title")`；alt 允许方括号，目标允许成对圆括号和反斜杠转义。 */
function markdownImageAt(body: string, bang: number): { url: ImageUrl; end: number } | null {
  let close = bang + 2;
  let depth = 1;
  while (close < body.length) {
    const ch = body[close]!;
    if (ch === "\\" && close + 1 < body.length) {
      close += 2;
      continue;
    }
    if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) {
        break;
      }
    }
    close += 1;
  }
  if (close >= body.length || body[close] !== "]") {
    return null;
  }
  const open = skipSpace(body, close + 1);
  if (body[open] !== "(") {
    return null;
  }

  let start: number;
  let end: number;
  let i = skipSpace(body, open + 1);
  if (i >= body.length) {
    return null;
  }
  if (body[i] === "<") {
    start = i + 1;
    let j = start;
    while (j < body.length && body[j] !== ">") {
      if (body[j] === "\n") {
        return null;
      }
      if (body[j] === "\\" && j + 1 < body.length) {
        j += 2;
      } else {
        j += 1;
      }
    }
    if (j >= body.length) {
      return null;
    }
    end = j;
    i = j + 1;
  } else {
    start = i;
    let parens = 0;
    let j = i;
    for (; j < body.length; j += 1) {
      const ch = body[j]!;
      if (ch === "\\" && j + 1 < body.length) {
        j += 1;
        continue;
      }
      if (ch === "\n") {
        break;
      }
      if (ch === "(") {
        parens += 1;
        continue;
      }
      if (ch === ")") {
        if (parens === 0) {
          break;
        }
        parens -= 1;
        continue;
      }
      if (ch === " " || ch === "\t") {
        break;
      }
    }
    end = j;
    i = j;
  }
  if (end === start) {
    return null;
  }

  i = skipSpace(body, i);
  if (body[i] === '"' || body[i] === "'" || body[i] === "(") {
    const closer = body[i] === "(" ? ")" : body[i]!;
    let j = i + 1;
    while (j < body.length && body[j] !== closer) {
      if (body[j] === "\\" && j + 1 < body.length) {
        j += 2;
      } else {
        j += 1;
      }
    }
    if (j >= body.length) {
      return null;
    }
    i = skipSpace(body, j + 1);
  }
  if (body[i] !== ")") {
    return null;
  }
  return { url: { url: body.slice(start, end), start, end }, end: i + 1 };
}

/** `<img ... src="url" ...>`；引号可单可双，也可以不带引号。 */
function htmlImageAt(body: string, open: number): { url: ImageUrl; end: number } | null {
  let i = open + 4;
  let src: Range | null = null;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) {
      i += 1;
    }
    if (i >= body.length) {
      return null;
    }
    if (body[i] === ">") {
      return src === null ? null : { url: { url: body.slice(src.start, src.end), ...src }, end: i + 1 };
    }
    if (body[i] === "/" && body[i + 1] === ">") {
      return src === null ? null : { url: { url: body.slice(src.start, src.end), ...src }, end: i + 2 };
    }
    const nameStart = i;
    while (i < body.length && !/[\s=/>]/.test(body[i]!)) {
      i += 1;
    }
    const name = body.slice(nameStart, i).toLowerCase();
    if (name === "") {
      i += 1;
      continue;
    }
    while (i < body.length && /\s/.test(body[i]!)) {
      i += 1;
    }
    let value: Range | null = null;
    if (body[i] === "=") {
      i += 1;
      while (i < body.length && /\s/.test(body[i]!)) {
        i += 1;
      }
      if (i >= body.length) {
        return null;
      }
      const quote = body[i]!;
      if (quote === '"' || quote === "'") {
        const start = i + 1;
        let j = start;
        while (j < body.length && body[j] !== quote) {
          j += 1;
        }
        if (j >= body.length) {
          return null;
        }
        value = { start, end: j };
        i = j + 1;
      } else {
        const start = i;
        while (i < body.length && !/[\s>]/.test(body[i]!)) {
          i += 1;
        }
        value = { start, end: i };
      }
    }
    if (name === "src" && value !== null && src === null) {
      src = value;
    }
  }
  return null;
}

function isTagBoundary(ch: string | undefined): boolean {
  return ch === undefined || ch === "/" || ch === ">" || /\s/.test(ch);
}

/** 正文里所有图片 URL 的位置；围栏代码块、行内代码与 HTML 注释里的不算。 */
export function imageUrls(body: string): ImageUrl[] {
  const ranges = codeRanges(body);
  const found: ImageUrl[] = [];
  let i = 0;
  while (i < body.length) {
    if (isCodeRange(ranges, i)) {
      i += 1;
      continue;
    }
    if (body.startsWith("<!--", i)) {
      const end = body.indexOf("-->", i + 4);
      i = end < 0 ? body.length : end + 3;
      continue;
    }
    if (body[i] === "!" && body[i + 1] === "[") {
      const image = markdownImageAt(body, i);
      if (image !== null) {
        found.push(image.url);
        i = image.end;
        continue;
      }
      i += 1;
      continue;
    }
    if (body[i] === "<" && body.slice(i, i + 4).toLowerCase() === "<img" && isTagBoundary(body[i + 4])) {
      const image = htmlImageAt(body, i);
      if (image !== null) {
        found.push(image.url);
        i = image.end;
        continue;
      }
    }
    i += 1;
  }
  return found;
}

/** 正文里是否有一处真实图片引用指向这个地址；供宿主判断预览引用时复用同一解析。 */
export function bodyReferencesImage(body: string, url: string): boolean {
  return imageUrls(body).some((item) => item.url === url);
}

/** 按图片 URL 改写正文；改写函数返回 null 时整体返回 null，调用方不能存半份。 */
export function rewriteImageUrls(
  body: string,
  rewrite: (url: string) => string | null,
): string | null {
  const urls = imageUrls(body);
  let result = "";
  let at = 0;
  for (const item of urls) {
    const next = rewrite(item.url);
    if (next === null) {
      return null;
    }
    result += body.slice(at, item.start) + next;
    at = item.end;
  }
  return result + body.slice(at);
}

/** 进编辑器前的正文：相对图片按笔记目录解析，内部媒体位走库根；代码示例里的图片语法不动。 */
export function toDisplayBodyAt(
  body: string,
  notePath = "",
  platform?: string,
  onExternal?: (displayUrl: string, original: string) => void,
): string {
  return (
    rewriteImageUrls(body, (url) => displayedUrl(url, notePath, platform, onExternal)) ??
    body
  );
}

/**
 * 落盘前的正文：协议地址与 blob 都换回相对路径；外部协议地址优先用原引用映射还原，
 * 缺映射时按当前笔记目录算相对路径；有查不到的 blob 就返回 null。
 */
export function toDiskBodyAt(
  body: string,
  relOfBlob: (url: string) => string | undefined,
  notePath = "",
  originalOf?: (url: string) => string | undefined,
): string | null {
  return rewriteImageUrls(body, (url) => {
    const relative = diskUrl(url, notePath, originalOf);
    if (relative !== null) {
      return relative;
    }
    if (url.startsWith("blob:")) {
      return relOfBlob(url) ?? null;
    }
    return url;
  });
}


/** 判断已显示的图片地址是否指向这个库内相对路径；忽略查询串、片段与编码差异。 */
export function mediaUrlMatches(src: string, libraryPath: string): boolean {
  let rest: string | null = null;
  if (src.startsWith(WIN_PREFIX)) {
    rest = src.slice(WIN_PREFIX.length);
  } else if (src.startsWith(OTHER_PREFIX)) {
    rest = src.slice(OTHER_PREFIX.length);
  }
  if (rest === null) {
    return false;
  }
  const path = splitSuffix(rest).path;
  return decodePath(path).join("/") === libraryPath.replaceAll("\\", "/");
}

/** 一次文件夹移动/重命名：库根相对路径的旧前缀换成新前缀。 */
export interface MediaPathMove {
  readonly from: string;
  readonly to: string;
}

function cleanLibraryPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
}

function encodedPath(path: string): string {
  return path
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

/**
 * 文件夹移动/重命名后，把已显示正文里位于该文件夹下的图片协议地址换到新库内路径；
 * 外部链接、blob 与未受影响的路径原样保留，用于不重载正文就保住当前草稿。
 */
export function remapDisplayedMediaPaths(
  body: string,
  moves: readonly MediaPathMove[],
): string {
  const normalized: MediaPathMove[] = [];
  for (const move of moves) {
    const from = cleanLibraryPath(move.from);
    const to = cleanLibraryPath(move.to);
    if (from !== "" && to !== "") {
      normalized.push({ from, to });
    }
  }
  if (normalized.length === 0) {
    return body;
  }
  return (
    rewriteImageUrls(body, (url) => {
      const protocol = protocolParts(url);
      if (protocol === null) {
        return url;
      }
      for (const move of normalized) {
        if (protocol.path !== move.from && !protocol.path.startsWith(`${move.from}/`)) {
          continue;
        }
        const prefix = url.startsWith(WIN_PREFIX) ? WIN_PREFIX : OTHER_PREFIX;
        const nextPath = move.to + protocol.path.slice(move.from.length);
        return prefix + encodedPath(nextPath) + protocol.suffix;
      }
      return url;
    }) ?? body
  );
}
