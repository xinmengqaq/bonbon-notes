/*
 * 文件夹行内重命名的纯逻辑：行内编辑状态形状、名称提取与错误归属。
 * 名称规则由后端 CleanTitle 校验，前端只把错误码映射到行内字段并保留输入。
 */

export interface FolderRenameEdit {
  readonly path: string;
  readonly name: string;
  readonly pending: boolean;
  readonly error: string | null;
  /** 错误属于名称字段时高亮输入框；其余错误只在行内显示文字。 */
  readonly invalid: boolean;
}

export interface FolderRenameHandlers {
  onChange(name: string): void;
  onSubmit(): void;
  /** Esc 取消回原行焦点；失焦取消不抢回焦点，由用户点到的新位置接管。 */
  onCancel(reason: "escape" | "blur"): void;
}

export type FolderRenameView = FolderRenameEdit & FolderRenameHandlers;

/** 文件夹路径最后一段就是行内编辑的初始名称；根目录不会进入重命名。 */
export function folderNameOf(path: string): string {
  const segments = path.split("/").filter((segment) => segment !== "");
  return segments.at(-1) ?? "";
}

/** 名称相关错误（空名、超长、非法、重名）在字段处显示；其余错误仍保留在行内提示。 */
export function renameFolderFieldOf(code: number): "name" | null {
  return code === 1002 || code === 1003 || code === 1004 || code === 1005 ? "name" : null;
}

/** 输入与当前文件夹名称完全相同则无需请求，按取消处理。 */
export function renameFolderUnchanged(path: string, name: string): boolean {
  return name === folderNameOf(path);
}
