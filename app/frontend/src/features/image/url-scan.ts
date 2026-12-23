import type { ImageUrl } from "./url.ts";

interface Range {
  start: number;
  end: number;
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
