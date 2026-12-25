/*
 * 命令面板的匹配与排序（S3 纯函数）：commands.ts 只接受命令元数据与笔记标题摘要，
 * 不 import 其他 feature、不持有副本、不调后端；面板与根层只调用这里。
 */

export interface PaletteCommand {
  id: string;
  label: string;
  category: string;
  keywords?: readonly string[];
}

export interface PaletteNote {
  path: string;
  title: string;
}

export interface PaletteRow {
  kind: "command" | "note";
  /** 列表渲染的稳定 key（命令与笔记前缀不同，互不冲突）。 */
  key: string;
  id: string;
  label: string;
  category: string;
}

function normalize(text: string): string {
  return text.trim().toLowerCase();
}

function tokensOf(query: string): string[] {
  return normalize(query)
    .split(/\s+/)
    .filter((token) => token !== "");
}

function commandScore(command: PaletteCommand, raw: string, tokens: readonly string[]): number {
  const label = normalize(command.label);
  const category = normalize(command.category);
  const keywords = (command.keywords ?? []).map(normalize);
  const fields = [label, category, ...keywords];
  if (!tokens.every((token) => fields.some((field) => field.includes(token)))) {
    return -1;
  }

  let score = 0;
  if (label === raw) {
    score += 500;
  } else if (label.startsWith(raw)) {
    score += 400;
  } else if (label.includes(raw)) {
    score += 300;
  }
  if (category.includes(raw)) {
    score += 60;
  }
  if (keywords.some((keyword) => keyword.includes(raw))) {
    score += 40;
  }
  // 多词查询（整串不连续出现在字段里）时，按每个词命中的位置给低权重，保持可比较。
  for (const token of tokens) {
    if (label.includes(token)) {
      score += 30;
    } else if (category.includes(token)) {
      score += 12;
    } else {
      score += 6;
    }
  }
  return score;
}

/**
 * 匹配命令：
 * - 空查询返回全部命令，保持传入（登记）顺序；
 * - 查询 trim + 小写后按空白拆词，每个词都必须命中命令名、分类或关键词之一；
 * - 命令名完全匹配 > 前缀 > 包含 > 分类/关键词命中；同分保持传入顺序。
 */
export function matchCommands(
  commands: readonly PaletteCommand[],
  query: string,
): PaletteCommand[] {
  const raw = normalize(query);
  if (raw === "") {
    return [...commands];
  }
  const tokens = tokensOf(query);
  return commands
    .map((command, index) => ({ command, index, score: commandScore(command, raw, tokens) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.command);
}

function noteScore(title: string, raw: string, tokens: readonly string[]): number {
  if (!tokens.every((token) => title.includes(token))) {
    return -1;
  }
  if (title === raw) {
    return 500;
  }
  if (title.startsWith(raw)) {
    return 400;
  }
  if (title.includes(raw)) {
    return 300;
  }
  return 100;
}

/**
 * 匹配笔记标题：空查询不返回任何笔记（空查询只列命令）；
 * 每个查询词都要出现在标题里；完全匹配 > 前缀 > 包含 > 分词命中，同分保持原顺序。
 */
export function matchNotes(notes: readonly PaletteNote[], query: string): PaletteNote[] {
  const raw = normalize(query);
  if (raw === "") {
    return [];
  }
  const tokens = tokensOf(query);
  return notes
    .map((note, index) => ({
      note,
      index,
      score: noteScore(normalize(note.title), raw, tokens),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.note);
}

/** 面板最终列：命令在前、笔记在后；笔记只在有查询词时出现。 */
export function paletteRows(
  commands: readonly PaletteCommand[],
  notes: readonly PaletteNote[],
  query: string,
): PaletteRow[] {
  const rows: PaletteRow[] = matchCommands(commands, query).map((command) => ({
    kind: "command",
    key: `command:${command.id}`,
    id: command.id,
    label: command.label,
    category: command.category,
  }));
  for (const note of matchNotes(notes, query)) {
    const label = note.title.trim() === "" ? "没有标题" : note.title.trim();
    rows.push({
      kind: "note",
      key: `note:${note.path}`,
      id: note.path,
      label,
      category: "打开笔记",
    });
  }
  return rows;
}
