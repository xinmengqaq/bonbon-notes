/*
 * 跨模块共用的纯类型。
 *
 * Result 的 data 是 unknown（见 internal/service/result.go）：后端返回的形状在这里手写一份，
 * 后端改了字段，这里要跟着改。
 */

/** 对应 internal/projects.Entry，时间为 Unix 毫秒。 */
export interface Project {
  id: string;
  name: string;
  path: string;
  pinned: boolean;
  lastOpenedAt: number;
}

/** 对应 internal/service/service.go 的 BootState。 */
export interface BootState {
  root: string | null;
  /** 当前库代际：换库、解绑、重新启用同一路径都会递增。 */
  gen: number;
  /** 启动时真正回滚过事务；后端第一次读取后消费，只随首个成功响应给出。 */
  recovered?: boolean;
  /** 尚未完成恢复的库根，等待单独重试。 */
  pending?: string[];
  /**
   * pending 是否来自可信配置：true 才是可信列表（含可信空列表）；
   * false 表示配置读取失败/未知，不能当作空列表；字段缺省同样按未知处理。
   */
  pendingKnown?: boolean;
}

/** 页签上显示的一篇的保存状态；由 autosave 给，页签只照着画。 */
export type SavePhase = "saved" | "dirty" | "saving" | "failed";

/** 对应 internal/service/boot.go 的 Root；recovered 只在这次启用真正回滚过时给出。 */
export interface RootInfo {
  path: string;
  gen: number;
  recovered?: boolean;
}

/** 对应用户级 settings.json；theme 只允许 default / blossom，codeBlock 只允许 compact / full，缺失或损坏时后端给默认值。 */
export interface Settings {
  theme: string;
  codeBlock: string;
}

/** 对应 internal/update.PlatformInfo：当前系统名称、版本号与架构。 */
export interface PlatformInfo {
  os: string;
  version: string;
  arch: string;
}

/** 对应 internal/update.Result：下载完成的安装包路径与文件名；主动取消时 data 为 null。 */
export interface UpdateDownloadResult {
  path: string;
  fileName: string;
}

/** 对应 service.UpdateProgress：下载进度事件；source 为 mirror / direct。 */
export interface UpdateProgress {
  received: number;
  total?: number;
  source: string;
}

/** 对应 internal/service/library.go 的 ListData：响应所属库代际与整库笔记。 */
export interface ListData {
  gen: number;
  notes: Note[];
}

/** 对应 internal/service/watch.go 的 WatchEvent；gen 是生成这条变化时的库代际。 */
export interface WatchEvent {
  kind: string;
  gen: number;
  note?: Note;
  id?: string;
  path?: string;
  /** 只在同一身份一对一改名时给出旧路径。 */
  previousPath?: string;
}

/** 对应 internal/service/watch.go 的 MediaEvent：外部图片新增/替换/删除的轻量失效通知。 */
export interface MediaEvent {
  path: string;
  gen: number;
}

/** 笔记的物理身份：id 确认 frontmatter，path 选中同一 id 多份中的具体文件。 */
export interface NoteRef {
  id: string;
  path: string;
}

/** 动作发起时捕获的目标快照；写请求的版本与代际由捕获的 baseMtime 和所属会话生成。 */
export interface NoteTarget extends NoteRef {
  baseMtime: number;
}

/** 对应 internal/service/folders.go 的 RevealItemInput：库根相对路径（库内已存在对象）与发起时库代际。 */
export interface RevealItemInput {
  path: string;
  gen: number;
}

/** 对应 internal/service/folders.go 的 OpenWorkspaceFolderInput：只带发起时库代际，不接收路径。 */
export interface OpenWorkspaceFolderInput {
  gen: number;
}

/** 对应 internal/service/folders.go 的 ListFoldersInput：只带发起时库代际。 */
export interface ListFoldersInput {
  gen: number;
}

/** 对应 internal/service/folders.go 的 ListFoldersData：库根相对目录列表（不含库根自身）。 */
export interface ListFoldersData {
  dirs: string[];
}

/** 对应 internal/service/folders.go 的 CreateFolderInput：父目录（空串表示库根）、名称与库代际。 */
export interface CreateFolderInput {
  parent: string;
  name: string;
  gen: number;
}

/** 对应 internal/service/folders.go 的 CreateFolderData：按磁盘实际大小写返回的新目录相对路径。 */
export interface CreateFolderData {
  path: string;
}

/** 对应 internal/service/items.go 的 CreateInInput：目标目录与新建笔记的字段。 */
export interface CreateInInput {
  dir: string;
  title?: string;
  tags?: string[];
  cover?: { data: string };
  body?: string;
  gen: number;
}

/** 对应 internal/service/folders.go 的 InspectFolderInput：库根相对目录路径与发起时库代际。 */
export interface InspectFolderInput {
  path: string;
  gen: number;
}

/** 对应 internal/service/folders.go 的 InspectFolderData：递归包含的三类数量与确认时内容指纹。 */
export interface InspectFolderData {
  notes: number;
  otherFiles: number;
  subfolders: number;
  fingerprint: string;
}

/** 对应 internal/service/items.go 的 DeleteItemTarget：笔记目标证据，或 kind 为 folder 的目录与确认时指纹。 */
export interface DeleteItemTarget {
  kind?: "folder";
  id?: string;
  path: string;
  baseMtime?: number;
  fingerprint?: string;
}

/** 对应 internal/service/items.go 的 DeleteItemsInput：一次批量删除的库代际与笔记/文件夹目标证据。 */
export interface DeleteItemsInput {
  gen: number;
  items: DeleteItemTarget[];
}

/** 对应 internal/service/items.go 的 DeletedItem：已移入回收站的笔记，或 kind 为 folder 的目录（id 为空）。 */
export interface DeletedItem {
  id: string;
  path: string;
  kind?: "folder";
}

/** 对应 internal/service/items.go 的 DeleteItemsData：按处理顺序去重后的已删对象（文件夹在前，笔记在后）。 */
export interface DeleteItemsData {
  deleted: DeletedItem[];
}

/** 对应 internal/service/items.go 的 DuplicateItemsInput：一次批量复制的库代际与源笔记目标证据。 */
export interface DuplicateItemsInput {
  gen: number;
  items: NoteTarget[];
}

/** 对应 internal/service/items.go 的 DuplicateItemsData：按请求顺序返回的每篇新建副本。 */
export interface DuplicateItemsData {
  notes: Note[];
}

/** 对应 internal/service/items_transfer.go 的 ItemTarget：笔记带 id/path/baseMtime；文件夹 kind 为 folder，带 path，移动时还须带指纹。 */
export interface ItemTarget {
  kind?: "folder";
  id?: string;
  path: string;
  baseMtime?: number;
  fingerprint?: string;
}

/** 对应 internal/service/items_transfer.go 的 PrecheckItemsInput：操作类型 move/copy、目标目录与来源对象。 */
export interface PrecheckItemsInput {
  gen: number;
  op: string;
  dest: string;
  items: ItemTarget[];
}

/** 对应 internal/service/items_transfer.go 的 PrecheckItem：一个归并顶层对象的预计落位、冲突、数量、文件夹指纹与未解析引用。 */
export interface PrecheckItem {
  kind: string;
  id?: string;
  path: string;
  target: string;
  noop?: boolean;
  conflict?: boolean;
  notes: number;
  otherFiles?: number;
  subfolders?: number;
  fingerprint?: string;
  unresolved?: string[];
}

/** 对应 internal/service/items_transfer.go 的 PrecheckItemsData。 */
export interface PrecheckItemsData {
  items: PrecheckItem[];
  conflicts?: string[];
  referencedBy?: string[];
}

/** 对应 internal/service/items_move_plan.go 的 MoveItemsInput：目标目录、要移动的笔记或文件夹与库代际。 */
export interface MoveItemsInput {
  gen: number;
  dest: string;
  items: ItemTarget[];
}

/** 对应 internal/service/items_move_plan.go 的 MovedItem：笔记带更新后的 Note，文件夹不带；NoOp 表示原位置无需移动。 */
export interface MovedItem {
  kind: string;
  id?: string;
  from: string;
  to: string;
  noop?: boolean;
  note?: Note;
}

/** 对应 internal/service/items_move_plan.go 的 MoveItemsData。 */
export interface MoveItemsData {
  moved: MovedItem[];
}

/** 对应 internal/service/items_copy.go 的 CopyItemsInput：目标目录、要复制的笔记或文件夹与库代际。 */
export interface CopyItemsInput {
  gen: number;
  dest: string;
  items: ItemTarget[];
}

/** 对应 internal/service/items_copy.go 的 CopiedFolder：新建文件夹副本的源与目标相对路径。 */
export interface CopiedFolder {
  from: string;
  to: string;
}

/** 对应 internal/service/items_copy.go 的 CopyItemsData。 */
export interface CopyItemsData {
  folders?: CopiedFolder[];
  notes: Note[];
}

/** 对应 internal/service/folders.go 的 RenameFolderInput：文件夹相对路径、新名称、确认指纹与库代际。 */
export interface RenameFolderInput {
  path: string;
  name: string;
  fingerprint: string;
  gen: number;
}

/** 对应 internal/service/folders.go 的 RenameFolderData：文件夹及每篇夹内笔记的旧/新路径。 */
export interface RenameFolderData {
  moved: MovedItem[];
}

/** 全库标签候选：篇数 + 第一次出现顺序由数据层统一派生，排序与固定归 S4。 */
export interface TagCandidate {
  tag: string;
  count: number;
}

/**
 * 对应 internal/note/note.go 的 Note。
 * 时间是 Go time.Time 编成的 RFC3339 字符串；cover 为空时后端省略这个字段。
 */
export type CatalogEntry = Omit<Note, "body"> & { preview: string; body?: undefined };
export type CachedNote = Note | CatalogEntry;
export interface BodyMatches { hits: Record<string, number>; failed: number }

export interface Note {
  id: string;
  title: string;
  path: string;
  cover?: string;
  tags: string[];
  body: string;
  created: string;
  updated: string;
  /** 文件修改时间（Unix 毫秒）；SaveBody 原样带回，后端用它认外部改动。 */
  mtime: number;
}
