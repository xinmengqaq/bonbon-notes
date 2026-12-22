import { createElement } from "react";
import type { AriaAttributes } from "react";
import { ArrowRight, ChevronRight, ChevronsDownUp, ChevronsUpDown, ClipboardPaste, ListChecks, ListTree, BookOpen, CircleAlert, Cloud, Copy, Ellipsis, File, FileText, Folder, FolderOpen, Leaf, Link, Minus, Pencil, Plus, RefreshCw, Save, Scissors, Search, Settings, Square, Trash2, X } from "lucide-react";

/*
 * 图标白名单：features/ 只认这里的名字，不直接 import lucide-react。
 * 加一个图标 = 在 GLYPHS 里加一行；没进这张表的图标不许出现在界面上。
 */

interface GlyphProps {
  size?: string | number;
  strokeWidth?: string | number;
  "aria-hidden"?: AriaAttributes["aria-hidden"];
}

/** lucide 不带品牌图标；GitHub 标记只在这里画，别处仍只认 Icon 的白名单。 */
function GitHubMark({ size = 24, ...rest }: GlyphProps) {
  return createElement(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 24 24",
      fill: "currentColor",
      "aria-hidden": rest["aria-hidden"],
      focusable: "false",
    },
    createElement("path", {
      d: "M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12",
    }),
  );
}

const GLYPHS = {
  outline: ListTree,
  arrowRight: ArrowRight,
  chevron: ChevronRight,
  collapse: ChevronsDownUp,
  expand: ChevronsUpDown,
  close: X,
  cloud: Cloud,
  copy: Copy,
  minimize: Minus,
  maximize: Square,
  restore: Copy,
  paste: ClipboardPaste,
  scissors: Scissors,
  selectAll: ListChecks,
  edit: Pencil,
  file: File,
  folder: Folder,
  folderOpen: FolderOpen,
  github: GitHubMark,
  leaf: Leaf,
  library: BookOpen,
  link: Link,
  more: Ellipsis,
  note: FileText,
  plus: Plus,
  read: BookOpen,
  refresh: RefreshCw,
  save: Save,
  search: Search,
  settings: Settings,
  trash: Trash2,
  warning: CircleAlert,
} as const;

export type IconName = keyof typeof GLYPHS;

interface IconProps {
  name: IconName;
  size?: number;
  strokeWidth?: number;
}

/** 白名单里的一个图标；颜色跟 currentColor 走。 */
export function Icon({ name, size = 17, strokeWidth = 1.75 }: IconProps) {
  return createElement(GLYPHS[name], {
    size,
    strokeWidth,
    "aria-hidden": true,
  });
}
