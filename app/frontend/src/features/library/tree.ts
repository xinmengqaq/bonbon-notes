/*
 * 目录树的纯逻辑：从整库平铺顺序派生可见行，不读副本、不写状态。
 * 每一级目录里文件夹行在前（名称自然排序），笔记行在后并沿用平铺顺序在该目录内的相对次序。
 * 路径包含关系一律按 / 分段判断，`工作` 与 `工作备份` 不是父子。
 */

export interface TreeFolderRow {
  kind: "folder";
  /** 工作区根目录下的相对路径，如 `工作/会议记录`；同时作为展开状态的键。 */
  path: string;
  /** 路径最后一段。 */
  name: string;
  /** 顶层文件夹为 0，每深一层加 1。 */
  depth: number;
  expanded: boolean;
}

export interface TreeNoteRow<T extends { path: string }> {
  kind: "note";
  row: T;
  /** 根目录笔记为 0；文件夹内的笔记等于所在文件夹层级加 1。 */
  depth: number;
}

export type TreeRow<T extends { path: string }> = TreeFolderRow | TreeNoteRow<T>;

interface FolderNode<T extends { path: string }> {
  name: string;
  path: string;
  depth: number;
  folders: Map<string, FolderNode<T>>;
  notes: T[];
}

const FOLDER_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** 视觉缩进最多 3 档（每档 14px），按最小宽度 900 的侧栏给笔记内容留出宽度。 */
export const MAX_TREE_INDENT = 3;

function segmentsOf(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "");
}

function compareFolders(
  a: { name: string; path: string },
  b: { name: string; path: string },
): number {
  const byName = FOLDER_COLLATOR.compare(a.name, b.name);
  if (byName !== 0) {
    return byName;
  }
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * 从现有平铺顺序派生可见树行，并把可信目录枚举的文件夹（含空文件夹）并入同一棵树。
 * 折叠文件夹只隐藏它的子目录和笔记，文件夹行本身仍可见。
 */
export function buildTree<T extends { path: string }>(
  rows: readonly T[],
  collapsed: ReadonlySet<string>,
  folderPaths: readonly string[] = [],
): TreeRow<T>[] {
  const root: FolderNode<T> = {
    name: "",
    path: "",
    depth: -1,
    folders: new Map(),
    notes: [],
  };

  function ensureFolder(segments: string[]): FolderNode<T> {
    let node = root;
    for (let index = 0; index < segments.length; index += 1) {
      const name = segments[index]!;
      let folder = node.folders.get(name);
      if (folder === undefined) {
        folder = {
          name,
          path: segments.slice(0, index + 1).join("/"),
          depth: index,
          folders: new Map(),
          notes: [],
        };
        node.folders.set(name, folder);
      }
      node = folder;
    }
    return node;
  }

  // 先登记可信目录枚举里的空文件夹与子目录；笔记路径稍后挂到对应目录。
  for (const folderPath of folderPaths) {
    const segments = segmentsOf(folderPath);
    if (segments.length > 0) {
      ensureFolder(segments);
    }
  }

  for (const row of rows) {
    const segments = segmentsOf(row.path);
    if (segments.length <= 1) {
      root.notes.push(row);
      continue;
    }
    const node = ensureFolder(segments.slice(0, -1));
    node.notes.push(row);
  }

  const visible: TreeRow<T>[] = [];

  function emitFolders(parent: FolderNode<T>): void {
    const folders = [...parent.folders.values()].sort(compareFolders);
    for (const folder of folders) {
      const expanded = !collapsed.has(folder.path);
      visible.push({
        kind: "folder",
        path: folder.path,
        name: folder.name,
        depth: folder.depth,
        expanded,
      });
      if (!expanded) {
        continue;
      }
      emitFolders(folder);
      for (const note of folder.notes) {
        visible.push({ kind: "note", row: note, depth: folder.depth + 1 });
      }
    }
  }

  emitFolders(root);
  for (const note of root.notes) {
    visible.push({ kind: "note", row: note, depth: 0 });
  }
  return visible;
}

/** 一个路径的全部祖先目录，从最外层到最内层；根目录对象返回空数组。 */
export function folderAncestorsOf(path: string): string[] {
  const segments = segmentsOf(path);
  const ancestors: string[] = [];
  for (let count = 1; count < segments.length; count += 1) {
    ancestors.push(segments.slice(0, count).join("/"));
  }
  return ancestors;
}

/** 整库笔记路径与可信目录枚举里的全部文件夹路径（去重），用于全部折叠与判断是否已全部折叠。 */
export function collectFolderPaths(
  notePaths: Iterable<string>,
  folderPaths: Iterable<string> = [],
): string[] {
  const folders = new Set<string>();
  for (const path of notePaths) {
    for (const folder of folderAncestorsOf(path)) {
      folders.add(folder);
    }
  }
  for (const path of folderPaths) {
    const segments = segmentsOf(path);
    for (let count = 1; count <= segments.length; count += 1) {
      folders.add(segments.slice(0, count).join("/"));
    }
  }
  return [...folders];
}

/** 从折叠集合里去掉目标路径的全部祖先，得到展开祖先后的新集合。 */
export function expandAncestors(
  collapsed: ReadonlySet<string>,
  path: string,
): Set<string> {
  const next = new Set(collapsed);
  for (const folder of folderAncestorsOf(path)) {
    next.delete(folder);
  }
  return next;
}

/** 库根相对路径的父目录；顶层对象返回空串（工作区根目录）。 */
export function parentDirOf(path: string): string {
  const segments = segmentsOf(path);
  return segments.length <= 1 ? "" : segments.slice(0, -1).join("/");
}

/** 筛选结果里的所属目录提示（如 `工作 / 会议记录`）；根目录笔记返回空串。 */
export function folderLabelOf(path: string): string {
  const segments = segmentsOf(path);
  if (segments.length <= 1) {
    return "";
  }
  return segments.slice(0, -1).join(" / ");
}

/** 工作区根目录在位置选择里的名称。 */
export const ROOT_LOCATION_LABEL = "工作区根目录";

/** 文件夹路径的显示名（如 `工作 / 会议记录`）；空串返回根目录名称。 */
export function folderPathLabel(path: string): string {
  const segments = segmentsOf(path);
  return segments.length === 0 ? ROOT_LOCATION_LABEL : segments.join(" / ");
}

/** 位置下拉选项：根目录在最前，其余文件夹按路径自然排序。 */
export interface FolderChoice {
  value: string;
  label: string;
}

export function folderChoices(folders: readonly string[]): FolderChoice[] {
  const sorted = [...folders].sort((a, b) =>
    FOLDER_COLLATOR.compare(folderPathLabel(a), folderPathLabel(b)),
  );
  return [
    { value: "", label: ROOT_LOCATION_LABEL },
    ...sorted.map((path) => ({ value: path, label: folderPathLabel(path) })),
  ];
}

/** 把真实层级折算成视觉缩进档位（0..MAX_TREE_INDENT）。 */
export function treeIndentOf(depth: number): number {
  if (!Number.isFinite(depth) || depth <= 0) {
    return 0;
  }
  return Math.min(Math.floor(depth), MAX_TREE_INDENT);
}
