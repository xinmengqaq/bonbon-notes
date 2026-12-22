/*
 * 动作表：按字符串 id 登记与分发，供当前页面动作与未来 E2 原生菜单复用。
 * actions.ts 只登记和调用，不承载业务规则；确认、弹窗与失败提示由调用方/UI 决定。
 */

export interface ActionDefinition<Context = unknown> {
  /** 菜单、原生菜单或命令面板使用的动作 id；空串非法。 */
  id: string;
  /** 菜单里显示的动作名。 */
  label: string;
  /** 命令面板里的分组名；不传时由调用方补默认分类。 */
  category?: string;
  /** 命令面板额外搜索词；菜单不显示。 */
  keywords?: readonly string[];
  run(context: Context): void | Promise<void>;
}

export interface ActionItem {
  id: string;
  label: string;
  category?: string;
  keywords?: readonly string[];
}

export interface ActionTable<Context = unknown> {
  /** 登记或替换一个动作；返回注销函数，只注销自己登记的那一版。 */
  register(definition: ActionDefinition<Context>): () => void;
  has(id: string): boolean;
  /** 按 id 分发；未登记返回 false，已登记执行完成后返回 true。 */
  run(id: string, context: Context): Promise<boolean>;
  /** 按给定顺序取菜单项元数据；未登记的 id 跳过。 */
  items(ids: readonly string[]): ActionItem[];
  /** 按登记顺序返回全部动作元数据；命令面板据此构造可搜索命令。 */
  all(): ActionItem[];
}

export function createActionTable<Context = unknown>(
  initial: readonly ActionDefinition<Context>[] = [],
): ActionTable<Context> {
  const entries = new Map<string, ActionDefinition<Context>>();

  function itemOf(definition: ActionDefinition<Context>): ActionItem {
    return {
      id: definition.id,
      label: definition.label,
      ...(definition.category === undefined ? {} : { category: definition.category }),
      ...(definition.keywords === undefined ? {} : { keywords: [...definition.keywords] }),
    };
  }

  function put(definition: ActionDefinition<Context>): void {
    if (definition.id.trim() === "") {
      throw new Error("action id is empty");
    }
    entries.set(definition.id, definition);
  }

  for (const definition of initial) {
    put(definition);
  }

  return {
    register(definition) {
      put(definition);
      return () => {
        if (entries.get(definition.id) === definition) {
          entries.delete(definition.id);
        }
      };
    },

    has(id) {
      return entries.has(id);
    },

    async run(id, context) {
      const definition = entries.get(id);
      if (definition === undefined) {
        return false;
      }
      await definition.run(context);
      return true;
    },

    items(ids) {
      const items: ActionItem[] = [];
      for (const id of ids) {
        const definition = entries.get(id);
        if (definition !== undefined) {
          items.push(itemOf(definition));
        }
      }
      return items;
    },

    all() {
      return [...entries.values()].map(itemOf);
    },
  };
}
