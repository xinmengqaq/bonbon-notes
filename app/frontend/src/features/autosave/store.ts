import type { Outcome } from "../../shared/call.ts";
import type { Note, NoteRef, NoteTarget, SavePhase } from "../../shared/types.ts";
import { createSaveSession } from "./store-session.ts";
import { createEditActions } from "./store-edit.ts";
import { createFlushActions } from "./store-flush.ts";
import { createConflictActions } from "./store-conflict.ts";

/** 保存成功的失败类型区分：外部/消失冲突只能由明确动作解决。 */
export type SaveFailureKind = "io" | "image" | "external" | "missing";

export type SaveFailureAction = "saveAs" | "reload" | "discard";

export interface Timers {
  after(fn: () => void, ms: number): unknown;
  cancel(handle: unknown): void;
}

export interface BlockedFailure {
  code: number;
  message: string;
}

export interface AutosaveDeps {
  /** 发 SaveBody；目标路径、版本与库代际都来自发起编辑时捕获的目标和当前会话。 */
  save(target: NoteTarget, body: string): Promise<Outcome<Note>>;
  /** 编辑器里这一刻要落盘的正文；key 是目标身份键；null 表示正文卡在没上传完的图片上。 */
  draftOf(key: string): string | null;
  /** draftOf 为 null 时解释原因；还在上传就回 null，等图片落盘后再 touch。 */
  blockedReasonOf?(key: string): string | null;
  /** 图片阻塞原因与错误码；没有时按 0 处理。 */
  blockedFailureOf?(key: string): BlockedFailure | null;
  /** 上一次确认落盘的正文；用来判断脏不脏（缓存确认副本，不含乐观显示）。 */
  savedOf(key: string): string | undefined;
  /** 弹确认框时告诉用户是哪一篇。 */
  titleOf(key: string): string;
  /** 另存当前草稿为新笔记（一次 Create 带标题/标签/封面/正文）；不提供时另存不可用。 */
  createCopy?(key: string, body: string): Promise<Outcome<Note>>;
  /** 重新读取磁盘最新可信版本；文件不在时 data 为 null。 */
  reloadDisk?(key: string): Promise<Outcome<Note | null>>;
  /** 另存成功后由根层把编辑器草稿与页签迁到新笔记。 */
  migrateSavedAs?(previous: NoteTarget, created: Note): void;
  /** 重载成功后由根层把最新磁盘正文显示到编辑器并释放旧草稿。 */
  applyReloaded?(previous: NoteTarget, note: Note): void;
  /** 明确放弃并成功重载后由根层刷新编辑器/副本；latest 为 null 表示文件已不存在，要清掉草稿与页签。 */
  applyDiscarded?(target: NoteTarget, latest: Note | null): void;
  /** 打开/定位某一篇的草稿（即使页签已关闭）；没有可显示目标时返回 false。 */
  locateDraft?(key: string): boolean;
  timers?: Timers;
}

export interface SaveFailure {
  /** 目标身份键与捕获身份，供重试/定位同 ID 多份中的具体文件。 */
  key: string;
  id: string;
  path: string;
  title: string;
  message: string;
  /** 后端错误码；桥失败等为 0。 */
  code: number;
  kind: SaveFailureKind;
  /** 冲突时最近拿到的磁盘侧笔记；只作线索/处理依据，不覆盖本地草稿。 */
  disk: Note | null;
  /** 关闭提示只代表已看见，仍算未保存。 */
  acknowledged: boolean;
  /** 正在进行的冲突处理动作；null 表示空闲。 */
  pendingAction: SaveFailureAction | null;
  /** 最近一次冲突处理失败的原因；没有时为 null。 */
  actionError: string | null;
}

export interface TargetSaveResult {
  ok: boolean;
  /** 保存确认后最新捕获的目标（含新版本/路径），删除请求应使用它。 */
  target?: NoteTarget;
  code?: number;
  message?: string;
}

/** 关窗确认框的三个回答；后端的关窗握手只认这三个字符串。 */
export type CloseChoice = "retry" | "close" | "cancel";

export interface AutosaveStore {
  /** 用户刚输入过：记下首次变脏时的目标，1.5 秒后保存这一篇。 */
  touch(target: NoteTarget): void;
  /** Ctrl+S：立刻保存，不等防抖；key 是目标身份键。 */
  saveNow(key: string, target?: NoteTarget): void;
  /** 确认框的重试；不传 key 时作用于当前提示。 */
  retry(key?: string): void;
  /** 确认框的取消：收起当前提示，未保存标记留着。 */
  dismiss(key?: string): void;
  /**
   * 删除成功后清掉这一目标的定时器、重试与失败记录。
   * 在途保存不动：删除和它排在同一目标的队列里，会先结束。
   */
  forget(key: string): void;
  /** 明确放弃本地草稿：先重载磁盘最新可信版本；读失败保留草稿/失败并给出 actionError。 */
  discard(key?: string): Promise<boolean>;
  /** 重新显示一条已关闭/未关闭的失败提示。 */
  present(key: string): boolean;
  /** 定位失败记录对应的草稿（页签已关闭时重新打开）；仍算未保存。 */
  locate(key: string): boolean;
  /** 外部改动已经同步进副本（没有草稿冲突时由 app 调用）：把落盘基线与目标快照换成外部版本。 */
  acceptExternal(target: NoteTarget, body: string): void;
  /** 同一目标版本变化（外部只改元数据/本地改名成功）：更新后续保存用的目标快照。 */
  retarget(target: NoteTarget): void;
  /** 同一身份显式改名：状态与捕获目标迁到新路径键，草稿基线保持不变。 */
  rename(previous: NoteRef, next: NoteTarget): void;
  /** 关窗前把没保存的都写一遍；全部成功才回 true，不按弹框是否可见判断。 */
  flush(): Promise<boolean>;
  /** 删除前只处理这一篇：取消该篇防抖、等待在途请求、保存最新草稿并返回确认目标。 */
  flushTarget(key: string): Promise<TargetSaveResult>;
  /**
   * 关窗失败后弹确认框并等用户回答；重复调用时旧的 Promise 按 cancel 收尾。
   * 页面在这里可能要等很久，不设超时。
   */
  askClose(): Promise<CloseChoice>;
  /** 用户点了按钮：交出回答并收起确认框。 */
  answerClose(choice: CloseChoice): void;
  /** 当前是否有待回答的关窗确认框。 */
  closePrompt(): boolean;
  /**
   * 关窗流程是否还在进行：从第一次 askClose 开始，重试后的第二次 flush 期间仍为 true。
   * 保存失败框靠它保持隐藏，不能只看 closePrompt。
   */
  closeInProgress(): boolean;
  phaseOf(key: string): SavePhase;
  /** 当前该弹的失败提示（同一份记录派生）；关闭后指向下一项。 */
  failure(): SaveFailure | null;
  /** 所有未解决的失败记录（含已关闭提示的）；同一份记录的只读视图。 */
  listFailures(): readonly SaveFailure[];
  /** 该目标是否有未解决的外部改动/文件消失冲突。 */
  hasConflict(key: string): boolean;
  /** 元数据或改名响应与确认基线不一致时登记外部冲突；不改基线、不解除旧冲突。 */
  reportConflict(target: NoteTarget, code?: number, disk?: Note | null): void;
  /** 有草稿时外部事件带来的磁盘侧线索；只记录线索，不改变草稿与阶段。 */
  observeExternal(ref: NoteRef, disk: Note | null): void;
  /** 另存冲突草稿为新笔记；成功后把草稿与失败状态迁到新 ID/路径，原文件不动。 */
  saveAs(key?: string): Promise<boolean>;
  /** 确认后重新读取磁盘最新可信版本并放弃本地草稿；失败保留原冲突与草稿。 */
  reload(key?: string): Promise<boolean>;
  subscribe(listener: () => void): () => void;
  dispose(): void;
}

/**
 * 保存策略：停止输入 1.5 秒发一次，失败按 1.5s / 3s / 6s 重试三次。
 * 草稿持有自己的保存基线：已确认正文与目标版本在首次变脏时捕获，只有实际发出的正文成功才推进；
 * 失败只撤本次乐观副本，不回退编辑器中的后续输入。2004/1001 停止用旧基线自动重试并进入冲突态。
 * 每篇失败按目标身份键分别记录；关闭提示只标记已看见，flush 仍按实际未保存项返回。
 */
export function createAutosaveStore(deps: AutosaveDeps): AutosaveStore {
  const session = createSaveSession(deps);
  return {
    ...createEditActions(session),
    ...createFlushActions(session),
    ...createConflictActions(session),
  };
}
