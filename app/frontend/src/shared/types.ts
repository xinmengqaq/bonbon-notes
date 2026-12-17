/*
 * 跨模块共用的纯类型。
 *
 * Result 的 data 是 unknown（见 internal/service/result.go）：后端返回的形状在这里手写一份，
 * 后端改了字段，这里要跟着改。
 */

/** 对应 internal/service/service.go 的 BootState。 */
export interface BootState {
  root: string | null;
  /** 启动时真正回滚过事务；后端第一次读取后消费，只随首个成功响应给出。 */
  recovered?: boolean;
  /** 尚未完成恢复的库根，等待单独重试。 */
  pending?: string[];
}

/** 页签上显示的一篇的保存状态；由 autosave 给，页签只照着画。 */
export type SavePhase = "saved" | "dirty" | "saving" | "failed";

/** 对应 internal/service/boot.go 的 Root；recovered 只在这次启用真正回滚过时给出。 */
export interface RootInfo {
  path: string;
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

/** 对应 internal/update.Result：下载完成的安装包路径与文件名。 */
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

/** 全库标签候选：篇数 + 第一次出现顺序由数据层统一派生，排序与固定归 S4。 */
export interface TagCandidate {
  tag: string;
  count: number;
}

/**
 * 对应 internal/note/note.go 的 Note。
 * 时间是 Go time.Time 编成的 RFC3339 字符串；cover 为空时后端省略这个字段。
 */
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
