import type { PaletteCommand } from "../../features/search/commands.ts";
import { createActionTable } from "../../features/shell/actions.ts";
import type { ActionItem, ActionTable } from "../../features/shell/actions.ts";
import { noteKey } from "../../shared/target.ts";
import type { NoteTarget } from "../../shared/types.ts";
import type { NoteActionContext } from "./notes.ts";

export const GLOBAL_COMMAND_IDS = [  "new-note",
  "new-folder",
  "save",
  "refresh-order",
  "locate-active",
  "open-settings",
] as const;

export interface GlobalCommandContext {
  activeKey: string | null;
  activeTarget: NoteTarget | null;
}

export interface GlobalCommandDeps {
  /** 与目录「新建笔记」同一入口：目录还没就绪时由 app 拦住。 */
  openCreate(): void;
  /** 与目录「新建文件夹」同一入口：目录还没就绪时由 app 拦住。 */
  openCreateFolder(): void;
  /** 手动保存当前篇；走 autosave 的立即保存能力。 */
  saveNow(key: string): void;
  refreshOrder(): void;
  /** 回到目录树并展开到当前笔记所在路径；由 app 组合搜索、标签与侧栏面板状态。 */
  locateActive(target: NoteTarget): void;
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
      id: "new-folder",
      label: "新建文件夹",
      category: "目录",
      keywords: ["文件夹", "目录", "创建", "folder"],
      run: () => {
        deps.openCreateFolder();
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
      id: "locate-active",
      label: "定位当前笔记",
      category: "目录",
      keywords: ["定位", "当前", "目录", "文件树", "找到"],
      run: ({ activeTarget }) => {
        if (activeTarget !== null) {
          deps.locateActive(activeTarget);
        }
      },
    },
    {
      id: "open-settings",
      label: "打开设置",
      category: "应用",
      keywords: ["设置", "主题", "关于"],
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
    if ((item.id === "save" || item.id === "locate-active") && active === null) {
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
