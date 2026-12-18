/*
 * 根层笔记动作编排：笔记动作表、原生右键菜单分发与删除确认后的清理流程。
 * 动作表原语在 shell；业务规则留在这里和所属模块，不塞进 shell/lib。
 * 只由 app.tsx 调用；React 状态（失败反馈、删除确认）通过注入回调接入，Node 可直接测。
 */
import type { NoteCache } from "./api/cache.ts";
import type { AutosaveStore, TargetSaveResult } from "./features/autosave/store.ts";
import type { EditorStore } from "./features/editor/store.ts";
import type { FormStore } from "./features/form/store.ts";
import type { ImageStore } from "./features/image/store.ts";
import { noteMenuAction } from "./features/library/store.ts";
import type { PaletteCommand } from "./features/search/commands.ts";
import { createActionTable } from "./features/shell/actions.ts";
import type { ActionItem, ActionTable } from "./features/shell/actions.ts";
import type { WorkspaceStore } from "./features/workspace/store.ts";
import type { Failed, Outcome } from "./shared/call.ts";
import { messageOf } from "./shared/errors.ts";
import { noteKey } from "./shared/target.ts";
import type { Note, NoteRef, NoteTarget } from "./shared/types.ts";

/** 原生右键和页面「更多」菜单共用的笔记动作 id；后端 OpenNoteMenu 仍返回这三个字符串。 */
export const NOTE_ACTION_IDS = ["edit", "duplicate", "delete"] as const;

export interface NoteActionContext {
  target: NoteTarget;
}

/** 失败出口由 app.tsx 注入：2008 确认框，其余 Toast。 */
export type ReportFailure = (title: string, failure: Failed) => void;

export interface NoteActionDeps {
  api: {
    cache: Pick<NoteCache, "get">;
    duplicate(target: NoteTarget): Promise<Outcome<Note>>;
    /** 本地成功写入映射：动作执行前把捕获目标解析成最新本地版本/路径。 */
    resolveTarget?(target: NoteTarget): NoteTarget;
  };
  form: Pick<FormStore, "open">;
  reportFailure: ReportFailure;
  /** 删除动作只请求打开确认框并捕获目标；真正删除走确认后的清理流程。 */
  requestDelete(target: NoteTarget): void;
}

export interface NoteActions {
  table: ActionTable<NoteActionContext>;
  /** 目录菜单要显示的标签与顺序。 */
  items: ActionItem[];
}

export function createNoteActions(deps: NoteActionDeps): NoteActions {
  const resolve = (target: NoteTarget): NoteTarget =>
    deps.api.resolveTarget?.(target) ?? target;
  const table = createActionTable<NoteActionContext>([
    {
      id: "edit",
      label: "编辑",
      category: "当前笔记",
      keywords: ["修改", "标题", "标签", "封面"],
      run: ({ target }) => {
        const resolved = resolve(target);
        const note = deps.api.cache.get(resolved.path);
        if (note !== undefined && note.id === resolved.id) {
          deps.form.open(note, resolved);
        }
      },
    },
    {
      id: "duplicate",
      label: "复制一份",
      category: "当前笔记",
      keywords: ["副本", "复制"],
      run: async ({ target }) => {
        const outcome = await deps.api.duplicate(resolve(target));
        if (!outcome.ok) {
          deps.reportFailure("没能复制这一页", outcome);
        }
      },
    },
    {
      id: "delete",
      label: "删除",
      category: "当前笔记",
      keywords: ["回收站", "删掉"],
      run: ({ target }) => {
        deps.requestDelete(resolve(target));
      },
    },
  ]);
  return { table, items: table.items(NOTE_ACTION_IDS) };
}

export interface NoteMenuDeps {
  api: {
    openNoteMenu(target: NoteTarget, x: number, y: number): Promise<Outcome<string>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
  };
  actions: Pick<ActionTable<NoteActionContext>, "run">;
  reportFailure: ReportFailure;
}

/**
 * 原生菜单打开后只认三个页面动作；空串、未知值和失败都不触发页面行为。
 * 菜单期间目标被外部删除或替换时，后续动作仍带打开菜单时捕获的旧目标，不会命中同 id 的另一份；
 * 若同一目标有本地成功写入记录，只推进到该本地版本/路径，不向副本猜外部改动。
 */
export async function openNoteMenuAction(
  target: NoteTarget,
  x: number,
  y: number,
  deps: NoteMenuDeps,
): Promise<void> {
  const resolved = deps.api.resolveTarget?.(target) ?? target;
  const outcome = await deps.api.openNoteMenu(resolved, x, y);
  if (!outcome.ok) {
    deps.reportFailure("没能打开笔记菜单", outcome);
    return;
  }
  const action = noteMenuAction(outcome.data);
  if (action !== null) {
    await deps.actions.run(action, { target: resolved });
  }
}

export interface RemoveNoteDeps {
  api: {
    remove(target: NoteTarget): Promise<Outcome<unknown>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
    /** 删除期间又产生新起草时需要把确认副本放回缓存，供另存/放弃处理。 */
    cache?: Pick<NoteCache, "getTarget" | "add"> &
      Partial<Pick<NoteCache, "confirmed">>;
  };
  /** 删除前只等待并保存这一篇；不能用全库 flush 或无法知道结果的 saveNow。 */
  autosave: Pick<AutosaveStore, "forget" | "flushTarget"> &
    Partial<Pick<AutosaveStore, "reportConflict">>;
  editor: Pick<EditorStore, "forget"> &
    Partial<Pick<EditorStore, "bodyOf" | "hasDraft">>;
  /** 删除成功后取消属于该目标的未完成图片任务；重复调用由 store 保证幂等。 */
  image?: Partial<Pick<ImageStore, "cancelTarget">>;
  workspace: Pick<WorkspaceStore, "get" | "close">;
  leaveEditor(): void;
  prepareBody(ref: NoteRef): void;
  reportFailure: ReportFailure;
}

/**
 * 删除确认后的清理：先只保存这一篇并确认最新目标，再发删除请求；
 * 保存失败、图片未完成或目标在等待中变化都在删除前停下并保留草稿。
 * 回收失败只反馈、不碰关联状态；回收成功后若请求在途期间又产生新草稿，
 * 保留副本/草稿并转入缺失冲突（可另存或明确放弃），否则清掉被删目标路径的状态并切到相邻页。
 */
export async function removeNote(target: NoteTarget, deps: RemoveNoteDeps): Promise<void> {
  const resolved = deps.api.resolveTarget?.(target) ?? target;
  const key = noteKey(resolved);
  let flushed: TargetSaveResult;
  try {
    flushed = await deps.autosave.flushTarget(key);
  } catch {
    flushed = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!flushed.ok) {
    deps.reportFailure("没能删掉这一页", {
      ok: false,
      code: flushed.code ?? 0,
      message: flushed.message ?? messageOf(undefined),
    });
    return;
  }
  const finalTarget = flushed.target ?? resolved;
  const ref: NoteRef = { id: finalTarget.id, path: finalTarget.path };
  const bodyBefore = deps.editor.bodyOf?.(ref);
  const hadDraft = deps.editor.hasDraft?.(ref) ?? false;
  const preserved =
    deps.api.cache?.confirmed?.(ref) ?? deps.api.cache?.getTarget(ref);
  const outcome = await deps.api.remove(finalTarget);
  if (!outcome.ok) {
    deps.reportFailure("没能删掉这一页", outcome);
    return;
  }
  // 目标已回收：该笔记的读图中/保存中/已完成图片任务都作废，迟到回包不能再写或结算。
  deps.image?.cancelTarget?.(ref);
  const hasDraftAfter = deps.editor.hasDraft?.(ref) ?? false;
  const bodyAfter = deps.editor.bodyOf?.(ref);
  // 删除请求在途时用户又输入：回收虽已成功，但期间新草稿不能跟着旧目标被清掉。
  const editedDuringDelete = hadDraft
    ? hasDraftAfter && bodyAfter !== bodyBefore
    : hasDraftAfter;
  if (editedDuringDelete) {
    if (preserved !== undefined) {
      deps.api.cache?.add(preserved);
    }
    const conflictTarget: NoteTarget =
      preserved === undefined
        ? finalTarget
        : { id: preserved.id, path: preserved.path, baseMtime: preserved.mtime };
    // 保留新草稿并登记为文件消失冲突，让用户另存或明确放弃；不提前清页签/草稿。
    deps.autosave.reportConflict?.(conflictTarget, 1001, null);
    return;
  }
  const finalKey = noteKey(ref);
  // 删完先让自动保存与编辑器忘掉这一目标，定时器才不会再拿草稿去发 SaveBody。
  deps.autosave.forget(finalKey);
  if (finalKey !== key) {
    deps.autosave.forget(key);
  }
  deps.editor.forget(ref);
  deps.leaveEditor();
  deps.workspace.close(finalKey);
  const next = deps.workspace.get().active;
  if (next !== null) {
    deps.prepareBody(next);
  }
}

export const GLOBAL_COMMAND_IDS = ["new-note", "save", "refresh-order", "open-settings"] as const;

export interface GlobalCommandContext {
  activeKey: string | null;
  activeTarget: NoteTarget | null;
}

export interface GlobalCommandDeps {
  /** 与目录「写一页」同一入口：目录还没就绪时由 app 拦住。 */
  openCreate(): void;
  /** 手动保存当前篇；走 autosave 的立即保存能力。 */
  saveNow(key: string): void;
  refreshOrder(): void;
  openSettings(): void;
}

export interface GlobalCommands {
  table: ActionTable<GlobalCommandContext>;
  items: ActionItem[];
}

/** 命令面板里的全局动作：用同一张 shell 动作表登记，执行入口由 app 注入。 */
export function createGlobalCommands(deps: GlobalCommandDeps): GlobalCommands {
  const table = createActionTable<GlobalCommandContext>([
    {
      id: "new-note",
      label: "新建笔记",
      category: "笔记",
      keywords: ["写一页", "创建", "create"],
      run: () => {
        deps.openCreate();
      },
    },
    {
      id: "save",
      label: "保存当前笔记",
      category: "笔记",
      keywords: ["保存", "save"],
      run: ({ activeKey }) => {
        if (activeKey !== null) {
          deps.saveNow(activeKey);
        }
      },
    },
    {
      id: "refresh-order",
      label: "刷新目录排序",
      category: "目录",
      keywords: ["刷新", "排序", "最近更新"],
      run: () => {
        deps.refreshOrder();
      },
    },
    {
      id: "open-settings",
      label: "打开设置",
      category: "应用",
      keywords: ["设置", "主题", "工作区", "关于"],
      run: () => {
        deps.openSettings();
      },
    },
  ]);
  return { table, items: table.items(GLOBAL_COMMAND_IDS) };
}

export interface PaletteCommandEntry extends PaletteCommand {
  run(): Promise<void>;
}

export interface PaletteCommandSources {
  noteActions: ActionTable<NoteActionContext>;
  globalCommands: ActionTable<GlobalCommandContext>;
  activeTarget: NoteTarget | null;
}

function paletteMeta(item: ActionItem): PaletteCommand {
  return {
    id: item.id,
    label: item.label,
    category: item.category ?? "命令",
    ...(item.keywords === undefined ? {} : { keywords: item.keywords }),
  };
}

/**
 * 把 shell 动作表的元数据拼成命令面板要的纯命令列表。
 * 笔记动作只在有当前页时出现并作用于当前页；保存命令没有当前页时也不出现。
 */
export function buildPaletteCommands(sources: PaletteCommandSources): PaletteCommandEntry[] {
  const active = sources.activeTarget;
  const activeKey = active === null ? null : noteKey(active);
  const commands: PaletteCommandEntry[] = [];
  for (const item of sources.globalCommands.all()) {
    if (item.id === "save" && active === null) {
      continue;
    }
    commands.push({
      ...paletteMeta(item),
      run: async () => {
        await sources.globalCommands.run(item.id, { activeKey, activeTarget: active });
      },
    });
  }
  if (active !== null) {
    for (const item of sources.noteActions.all()) {
      commands.push({
        ...paletteMeta(item),
        run: async () => {
          await sources.noteActions.run(item.id, { target: active });
        },
      });
    }
  }
  return commands;
}
