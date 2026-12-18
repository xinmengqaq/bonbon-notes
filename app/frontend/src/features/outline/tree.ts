import type { Chapter } from "../../shared/chapters.ts";

interface Row extends Chapter {
  depth: number;
  key: string;
  branch: boolean;
  expanded: boolean;
  cover: boolean;
}

/** 只用实际出现的层级；同名项的序号只供恢复折叠状态，跳转始终使用当前节点 id。 */
export function outlineTree(chapters: readonly Chapter[], current: number | null, limit: number, folded: Set<string>) {
  const cover = chapters[0]?.level === 1 && !chapters.slice(1).some((item) => item.level === 1);
  const rows: Row[] = [];
  const path: Row[] = [];
  const counts = new Map<string, number>();
  const branches: string[] = [];
  let active: number | undefined;
  for (const [i, item] of chapters.entries()) {
    while (path.length && path.at(-1)!.level >= item.level) path.pop();
    const name = `${item.level}:${item.title}`;
    const count = (counts.get(name) ?? 0) + 1;
    counts.set(name, count);
    const key = `${count}:${name}`;
    const child = chapters[i + 1];
    const branch = !!child && child.level > item.level && child.level <= limit;
    if (branch) branches.push(key);
    if (item.level <= limit && path.every((parent) => parent.expanded)) {
      const row = { ...item, key, branch, expanded: !folded.has(key), depth: Math.max(0, path.length - Number(cover)), cover: cover && i === 0 };
      rows.push(row);
      path.push(row);
    }
    if (current === item.id) active = path.at(-1)?.id;
  }
  return { rows, active, branches, collapsed: branches.every((key) => folded.has(key)) };
}
