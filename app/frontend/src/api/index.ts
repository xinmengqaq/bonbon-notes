import { Service, events as mygoEvents } from "../generated/mygo.ts";
import { call } from "../shared/call.ts";
import type { Outcome } from "../shared/call.ts";
import type { BootState, Note, RootInfo, Settings } from "../shared/types.ts";
import { createCache } from "./cache.ts";
import { createEvents } from "./events.ts";
import { createMutations } from "./mutation.ts";

/**
 * 前端调后端的唯一入口。别处不许 import generated/。
 * 每个工作区会话各建一份：缓存、写队列与事件订阅跟着会话走，换库后旧请求只会碰旧对象。
 */
export function createApi() {
  /** 整库读入；笔记副本从这里来。 */
  function list(): Promise<Outcome<Note[]>> {
    return call(Service.list());
  }

  const cache = createCache(list);
  const events = createEvents(cache, mygoEvents.watchChange);
  const mutations = createMutations(cache, {
    save: (input) => call(Service.saveBody(input)),
    updateMeta: (input) => call(Service.updateMeta(input)),
    // 后端忽略 id，标题、标签与封面才是 Create 的数据；传空串让生成的 MetaInput 形状完整。
    create: (input) =>
      call(
        Service.create({
          id: "",
          title: input.title,
          tags: input.tags,
          ...(input.cover === undefined ? {} : { cover: input.cover }),
        }),
      ),
    duplicate: (id) => call(Service.duplicate(id)),
    remove: (id) => call(Service.delete(id)),
  });

  return {
    bootState: (): Promise<Outcome<BootState>> => call(Service.bootState()),
    /** 取消时 data 是 null，不是失败。 */
    pickRoot: (): Promise<Outcome<RootInfo | null>> => call(Service.pickRoot()),
    /** 重试待恢复库根；不切换当前启用的库。 */
    retryPendingRoot: (path: string): Promise<Outcome<unknown>> =>
      call<unknown>(Service.retryPendingRoot(path)),
    /** 解除当前工作区绑定；文件不动。 */
    unbindRoot: (): Promise<Outcome<unknown>> => call<unknown>(Service.unbindRoot()),
    /** 读用户级设置；缺失或损坏时后端给默认主题。 */
    getSettings: (): Promise<Outcome<Settings>> => call<Settings>(Service.getSettings()),
    /** 写用户级设置；成功返回更新后的完整设置。 */
    updateSettings: (theme: string): Promise<Outcome<Settings>> =>
      call<Settings>(Service.updateSettings({ theme })),
    /** 用系统浏览器打开后端放行的 GitHub 链接。 */
    openExternal: (url: string): Promise<Outcome<unknown>> =>
      call<unknown>(Service.openExternal(url)),
    list,
    /** 笔记副本：全前端只此一份，目录、搜索、页签都从它取。 */
    cache,
    /** 外部改动事件：订阅后按规则更新副本，再交给 app 同步编辑器与页签。 */
    events,
    /** 正文保存：先改副本，失败回滚，成功用响应 Note 换副本。 */
    saveBody: mutations.saveBody,
    /** 标题与标签：成功后用响应 Note 换副本；改名后的路径和 mtime 以后端为准。 */
    updateMeta: mutations.updateMeta,
    /** 新建：成功后把新笔记插进副本。 */
    create: mutations.create,
    /** 复制一份：成功后把响应里的副本插进笔记副本。 */
    duplicate: mutations.duplicate,
    /** 删除：和这一篇的保存排队，成功后从副本里移除。 */
    remove: mutations.remove,
    /** 正文插图立刻落盘，回相对路径；插图不进事务。 */
    saveImage: (id: string, data: string): Promise<Outcome<string>> =>
      call<string>(Service.saveImage({ id, data })),
    /** 原生右键菜单：返回 edit / duplicate / delete，空串表示没选、没有页面动作。 */
    openNoteMenu: (id: string, x: number, y: number): Promise<Outcome<string>> =>
      call<string>(Service.openNoteMenu({ id, x, y })),
  };
}

export type Api = ReturnType<typeof createApi>;
