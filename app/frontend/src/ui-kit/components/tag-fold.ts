export interface TagFold {
  /** shown[0] 在完整标签数组里的下标；删除时必须用它还原原下标。 */
  start: number;
  shown: string[];
}

/** 折叠时只取五个：默认开头五个，刚加过标签时取末尾五个。 */
export function foldTags(tags: string[], foldAt: number, tail: boolean): TagFold {
  const start = tail ? Math.max(0, tags.length - foldAt) : 0;
  return { start, shown: tags.slice(start, start + foldAt) };
}
