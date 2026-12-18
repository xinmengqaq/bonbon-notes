/*
 * 图片地址与正文之间的纯转换：显示时相对路径换协议地址，保存时换回相对路径。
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

/** 新布局把封面/插图收在 .bonbon-notes/，旧库的 covers/ 与 media/ 继续认。 */
const MEDIA_DIRS = ["media/", "covers/", ".bonbon-notes/media/", ".bonbon-notes/covers/"];

/**
 * 平台跟着运行时走；浏览器检查站点没有真运行时，按 Windows 走。
 * 不 import mygo-runtime 的 runtime()：mock 站点里会抛。
 */
function platformName(platform?: string): string {
  if (platform !== undefined) {
    return platform;
  }
  const host = globalThis as { mygo?: { platform?: unknown } };
  const value = host.mygo?.platform;
  return typeof value === "string" && value !== "" ? value : "win32";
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
  const encoded = relative.split("/").map(encodeURIComponent).join("/");
  return (platformName(platform) === "win32" ? WIN_PREFIX : OTHER_PREFIX) + encoded;
}

/** 协议地址换回相对路径；不是这两种协议地址时返回 null。 */
function relativeOfProtocol(url: string): string | null {
  let rest: string | null = null;
  if (url.startsWith(WIN_PREFIX)) {
    rest = url.slice(WIN_PREFIX.length);
  } else if (url.startsWith(OTHER_PREFIX)) {
    rest = url.slice(OTHER_PREFIX.length);
  }
  if (rest === null) {
    return null;
  }
  return rest.split("/").map(decodeSegment).join("/");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** 只看图片 URL：相对 media/covers（含 .bonbon-notes 下的新目录）才转换，别的相对路径不猜。 */
function displayedUrl(url: string, platform?: string): string {
  const slashed = url.replaceAll("\\", "/");
  let relative = slashed;
  while (relative.startsWith("./")) {
    relative = relative.slice(2);
  }
  if (MEDIA_DIRS.some((dir) => relative.startsWith(dir))) {
    return mediaUrl(relative, platform);
  }
  return url;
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

/** 进编辑器前的正文：相对图片地址换协议地址，代码示例里的图片语法不动。 */
export function toDisplayBody(body: string, platform?: string): string {
  return rewriteImageUrls(body, (url) => displayedUrl(url, platform)) ?? body;
}

/** 落盘前的正文：协议地址与 blob 都换回相对路径；有查不到的 blob 就返回 null。 */
export function toDiskBody(
  body: string,
  relOfBlob: (url: string) => string | undefined,
): string | null {
  return rewriteImageUrls(body, (url) => {
    const relative = relativeOfProtocol(url);
    if (relative !== null) {
      return relative;
    }
    if (url.startsWith("blob:")) {
      return relOfBlob(url) ?? null;
    }
    return url;
  });
}
