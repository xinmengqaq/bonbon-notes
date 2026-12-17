/*
 * 根层笔记动作编排：笔记动作表、原生右键菜单分发与删除确认后的清理流程。
 * 动作表原语在 shell；业务规则留在这里和所属模块，不塞进 shell/lib。
 * 只由 app.tsx 调用；React 状态（失败反馈、删除确认）通过注入回调接入，Node 可直接测。
 */
import type { NoteCache } from "./api/cache.ts";
import type { AutosaveStore } from "./features/autosave/store.ts";
import type { EditorStore } from "./features/editor/store.ts";
import type { FormStore } from "./features/form/store.ts";
import { noteMenuAction } from "./features/library/store.ts";
import type { PaletteCommand } from "./features/search/commands.ts";
import { createActionTable } from "./features/shell/actions.ts";
import type { ActionItem, ActionTable } from "./features/shell/actions.ts";
import type { WorkspaceStore } from "./features/workspace/store.ts";
import type { Failed, Outcome } from "./shared/call.ts";
import type { Note } from "./shared/types.ts";

/** 原生右键和页面「更多」菜单共用的笔记动作 id；后端 OpenNoteMenu 仍返回这三个字符串。 */
export const NOTE_ACTION_IDS = ["edit", "duplicate", "delete"] as const;

export interface NoteActionContext {
  noteId: string;
}

/** 失败出口由 app.tsx 注入：2008 确认框，其余 Toast。 */
export type ReportFailure = (title: string, failure: Failed) => void;

export interface NoteActionDeps {
  api: {
    cache: Pick<NoteCache, "getById">;
    duplicate(id: string): Promise<Outcome<Note>>;
  };
  form: Pick<FormStore, "open">;
  reportFailure: ReportFailure;
  /** 删除动作只请求打开确认框；真正删除走确认后的清理流程。 */
  requestDelete(noteId: string): void;
}

export interface NoteActions {
  table: ActionTable<NoteActionContext>;
  /** 目录菜单要显示的标签与顺序。 */
  items: ActionItem[];
}

export function createNoteActions(deps: NoteActionDeps): NoteActions {
  const table = createActionTable<NoteActionContext>([
    {
      id: "edit",
      label: "编辑",
      category: "当前笔记",
      keywords: ["修改", "标题", "标签", "封面"],
      run: ({ noteId }) => {
        const note = deps.api.cache.getById(noteId);
        if (note !== undefined) {
          deps.form.open(note);
        }
      },
    },
    {
      id: "duplicate",
      label: "复制一份",
      category: "当前笔记",
      keywords: ["副本", "复制"],
      run: async ({ noteId }) => {
        const outcome = await deps.api.duplicate(noteId);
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
      run: ({ noteId }) => {
        deps.requestDelete(noteId);
      },
    },
  ]);
  return { table, items: table.items(NOTE_ACTION_IDS) };
}

export interface NoteMenuDeps {
  api: {
    openNoteMenu(id: string, x: number, y: number): Promise<Outcome<string>>;
  };
  actions: Pick<ActionTable<NoteActionContext>, "run">;
  reportFailure: ReportFailure;
}

/** 原生菜单打开后只认三个页面动作；空串、未知值和失败都不触发页面行为。 */
export async function openNoteMenuAction(
  id: string,
  x: number,
  y: number,
  deps: NoteMenuDeps,
): Promise<void> {
  const outcome = await deps.api.openNoteMenu(id, x, y);
  if (!outcome.ok) {
    deps.reportFailure("没能打开笔记菜单", outcome);
    return;
  }
  const action = noteMenuAction(outcome.data);
  if (action !== null) {
    await deps.actions.run(action, { noteId: id });
  }
}

export interface RemoveNoteDeps {
  api: {
    remove(id: string): Promise<Outcome<unknown>>;
  };
  autosave: Pick<AutosaveStore, "forget">;
  editor: Pick<EditorStore, "forget">;
  workspace: Pick<WorkspaceStore, "get" | "close">;
  leaveEditor(): void;
  prepareBody(id: string): void;
  reportFailure: ReportFailure;
}

/**
 * 删除确认后的清理：失败只反馈、不碰关联状态；
 * 成功后先忘掉自动保存与草稿，再把当前页切到相邻页并准备显示格式正文。
 */
export async function removeNote(id: string, deps: RemoveNoteDeps): Promise<void> {
  const outcome = await deps.api.remove(id);
  if (!outcome.ok) {
    deps.reportFailure("没能删掉这一页", outcome);
    return;
  }
  // 删完先让自动保存与编辑器忘掉这篇，定时器才不会再拿草稿去发 SaveBody。
  deps.autosave.forget(id);
  deps.editor.forget(id);
  deps.leaveEditor();
  deps.workspace.close(id);
  const next = deps.workspace.get().activeId;
  if (next !== null) {
    deps.prepareBody(next);
  }
}

export const GLOBAL_COMMAND_IDS = ["new-note", "save", "refresh-order", "open-settings"] as const;

export interface GlobalCommandContext {
  activeNoteId: string | null;
}

export interface GlobalCommandDeps {
  /** 与目录「写一页」同一入口：目录还没就绪时由 app 拦住。 */
  openCreate(): void;
  /** 手动保存当前篇；走 autosave 的立即保存能力。 */
  saveNow(noteId: string): void;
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
      run: ({ activeNoteId }) => {
        if (activeNoteId !== null) {
          deps.saveNow(activeNoteId);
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
  activeNoteId: string | null;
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
  const active = sources.activeNoteId;
  const commands: PaletteCommandEntry[] = [];
  for (const item of sources.globalCommands.all()) {
    if (item.id === "save" && active === null) {
      continue;
    }
    commands.push({
      ...paletteMeta(item),
      run: async () => {
        await sources.globalCommands.run(item.id, { activeNoteId: active });
      },
    });
  }
  if (active !== null) {
    for (const item of sources.noteActions.all()) {
      commands.push({
        ...paletteMeta(item),
        run: async () => {
          await sources.noteActions.run(item.id, { noteId: active });
        },
      });
    }
  }
  return commands;
}
