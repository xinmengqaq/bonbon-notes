import type { Fonts } from "../generated/mygo.ts";
import { Service, events as mygoEvents } from "../generated/mygo.ts";
import { call } from "../shared/call.ts";
import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import type {
  BootState,
  ListData,
  Note,
  NoteTarget,
  PlatformInfo,
  RootInfo,
  Settings,
  UpdateDownloadResult,
  UpdateProgress,
} from "../shared/types.ts";
import { createCache } from "./cache.ts";
import { createEvents } from "./events.ts";
import { createMutations } from "./mutation.ts";
import type { MutationHooks } from "./mutation.ts";

function failure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

function validTarget(target: NoteTarget): boolean {
  return (
    target.id !== "" &&
    target.path !== "" &&
    Number.isFinite(target.baseMtime) &&
    target.baseMtime > 0
  );
}

/**
 * 前端调后端的唯一入口。别处不许 import generated/。
 * 每个工作区会话各建一份：缓存、写队列与事件订阅跟着会话走，换库后旧请求只会碰旧对象。
 * 会话持有自己的库代际：List 响应、watch 事件、写请求与图片任务都按它拒绝旧会话的迟到结果。
 */
export function createApi(initialGen = 0, hooks: MutationHooks = {}) {
  let gen = initialGen;

  /** 整库读入；笔记副本从这里来。 */
  function list(): Promise<Outcome<ListData>> {
    return call<ListData>(Service.list());
  }

  const cache = createCache(list, () => gen);
  const mutations = createMutations(
    cache,
    {
      save: (input) => call<Note>(Service.saveBody(input)),
      updateMeta: (input) => call<Note>(Service.updateMeta(input)),
      create: (input) => call<Note>(Service.create(input)),
      duplicate: (input) => call<Note>(Service.duplicate(input)),
      remove: (input) => call<unknown>(Service.delete(input)),
    },
    () => gen,
    hooks,
  );
  // 外部事件先使对应身份的旧路径本地映射失效；即使事件只留下草稿冲突线索、不改副本也生效。
  const events = createEvents(cache, mygoEvents.watchChange, () => gen, (id, paths) =>
    mutations.invalidateTargets(id, paths),
  );

  return {
    /** 当前会话的库代际；初始会话在 BootState 给出后同步，换库新会话直接带入 PickRoot 的代际。 */
    gen: (): number => gen,
    setGen: (next: number): void => {
      gen = next;
    },
    /** 旧会话释放：代际清零，所有在途回包与迟到事件都不会再进入任何新会话。 */
    dispose: (): void => {
      gen = 0;
    },
    bootState: (): Promise<Outcome<BootState>> => call(Service.bootState()),
    /** 取消时 data 是 null，不是失败。 */
    pickRoot: (): Promise<Outcome<RootInfo | null>> => call(Service.pickRoot()),
    /** 重试待恢复库根；不切换当前启用的库。 */
    retryPendingRoot: (path: string): Promise<Outcome<unknown>> =>
      call<unknown>(Service.retryPendingRoot(path)),
    /** 解除当前工作区绑定；文件不动。 */
    unbindRoot: (): Promise<Outcome<unknown>> => call<unknown>(Service.unbindRoot()),
    /** 读用户级设置；缺失或损坏时后端给默认值。 */
    getFonts: (): Promise<Outcome<Fonts>> => call<Fonts>(Service.getFonts()),
    updateFonts: (previous: Fonts, next: Fonts): Promise<Outcome<Fonts>> =>
      call<Fonts>(Service.updateFonts(previous, next)),

    getSettings: (): Promise<Outcome<Settings>> => call<Settings>(Service.getSettings()),
    /** 写用户级设置；成功返回更新后的完整设置。 */
    updateSettings: (theme: string, codeBlock: string): Promise<Outcome<Settings>> =>
      call<Settings>(Service.updateSettings({ theme, codeBlock })),
    /** 用系统浏览器打开后端放行的 GitHub 链接。 */
    openExternal: (url: string): Promise<Outcome<unknown>> =>
      call<unknown>(Service.openExternal(url)),
    /** 检测当前 Windows 版本与架构；关于页显示并匹配安装包。 */
    platformInfo: (): Promise<Outcome<PlatformInfo>> =>
      call<PlatformInfo>(Service.platformInfo()),
    /** 下载安装包：后端先核对发布信息与摘要再下载，取消时 data 为 null；进度走 update:progress 事件。 */
    downloadUpdate: (
      input: {
        url: string;
        fileName: string;
        size: number;
        version: string;
        sha256: string;
      },
      signal?: AbortSignal,
    ): Promise<Outcome<UpdateDownloadResult | null>> =>
      call<UpdateDownloadResult | null>(
        signal === undefined
          ? Service.downloadUpdate(input)
          : Service.downloadUpdate.with({ signal })(input),
      ),
    /** 打开最近一次下载成功的安装包。 */
    openUpdateInstaller: (): Promise<Outcome<unknown>> =>
      call<unknown>(Service.openUpdateInstaller()),
    /** 订阅下载进度事件；返回退订函数。 */
    subscribeUpdateProgress: (listener: (progress: UpdateProgress) => void): (() => void) =>
      mygoEvents.updateProgress.on(listener),
    list,
    /** 笔记副本：全前端只此一份，目录、搜索、页签都从它取。 */
    cache,
    /** 外部改动事件：订阅后按规则更新副本，再交给 app 同步编辑器与页签。 */
    events,
    /** 本地成功写过的目标映射：旧表单/确认/菜单目标发请求前据此解析最新本地版本。 */
    resolveTarget: mutations.resolveTarget,
    /** 外部事件/重载/放弃后清掉对应旧路径的本地成功映射。 */
    invalidateTargets: mutations.invalidateTargets,
    /** 正文保存：先改捕获目标路径的副本，失败回滚，成功用响应 Note 精确更新副本。 */
    saveBody: mutations.saveBody,
    /** 标题与标签：成功后用响应 Note 精确更新旧目标路径；不传正文。 */
    updateMeta: mutations.updateMeta,
    /** 新建：成功后把新笔记按路径插进副本。 */
    create: mutations.create,
    /** 复制一份：成功后把响应里的副本按路径插进副本。 */
    duplicate: mutations.duplicate,
    /** 删除：和这一目标的保存排队，成功后只移除指定路径。 */
    remove: mutations.remove,
    /** 正文插图立刻落盘，回相对路径；插图不进事务；目标证据来自发起插入时捕获并按本地成功映射推进。 */
    saveImage: async (target: NoteTarget, data: string): Promise<Outcome<string>> => {
      const requestGen = gen;
      const resolved = mutations.resolveTarget(target);
      // 发送前核对解析后的目标仍是本会话当前确认副本，且版本证据没有过期。
      if (!validTarget(resolved) || requestGen <= 0) {
        return failure();
      }
      const confirmed = cache.confirmed({ id: resolved.id, path: resolved.path });
      if (confirmed === undefined) {
        return failure();
      }
      if (confirmed.mtime !== resolved.baseMtime) {
        return { ok: false, code: 2004, message: messageOf(2004) };
      }
      const outcome = await call<string>(
        Service.saveImage({
          id: resolved.id,
          data,
          path: resolved.path,
          baseMtime: resolved.baseMtime,
          gen: requestGen,
        }),
      );
      if (requestGen !== gen) {
        return failure();
      }
      return outcome;
    },
    /** 原生右键菜单：返回 edit / duplicate / delete，空串表示没选、没有页面动作。 */
    openNoteMenu: async (
      target: NoteTarget,
      x: number,
      y: number,
    ): Promise<Outcome<string>> => {
      const requestGen = gen;
      const resolved = mutations.resolveTarget(target);
      if (resolved.id === "" || resolved.path === "" || requestGen <= 0) {
        return failure();
      }
      const outcome = await call<string>(
        Service.openNoteMenu({
          id: resolved.id,
          path: resolved.path,
          gen: requestGen,
          x,
          y,
        }),
      );
      if (requestGen !== gen) {
        return failure();
      }
      return outcome;
    },
  };
}

export type Api = ReturnType<typeof createApi>;
