/*
 * 根层会话编排：一个工作区的前端状态、跨工作区保留的控制面，
 * 以及换库/解绑时「先 flush、再切换或保留旧会话」的完整流程。
 * 只由 app.tsx 调用；不依赖 React，Node 单测直接注入假会话与 boot。
 */
import { createApi } from "./api/index.ts";
import type { Api } from "./api/index.ts";
import { createAutosaveStore } from "./features/autosave/store.ts";
import type { AutosaveStore } from "./features/autosave/store.ts";
import { createBootStore } from "./features/boot/store.ts";
import type { BootStore } from "./features/boot/store.ts";
import { createEditorStore } from "./features/editor/store.ts";
import { createFormStore } from "./features/form/store.ts";
import { createImageStore } from "./features/image/store.ts";
import type { ImageStore } from "./features/image/store.ts";
import { createLibraryStore } from "./features/library/store.ts";
import { createSearchStore } from "./features/search/store.ts";
import { createAppearanceStore } from "./features/settings/appearance.ts";
import type { WorkspaceActionResult } from "./features/settings/store.ts";
import { createTagFilterStore } from "./features/tag-filter/store.ts";
import { createWorkspaceStore } from "./features/workspace/store.ts";

/** 一个工作区的全部前端状态；换库/解绑时整组换新，旧的缓存与在途请求不再被新库看见。 */
export function createSession() {
  const api = createApi();
  const library = createLibraryStore(api.cache);
  const search = createSearchStore();
  const tagFilter = createTagFilterStore();
  const form = createFormStore(api.create, api.updateMeta);
  const editor = createEditorStore(api.cache);
  const image = createImageStore({ saveImage: api.saveImage });
  const workspace = createWorkspaceStore();
  const autosave = createAutosaveStore({
    save: api.saveBody,
    // 落到磁盘的正文总是相对路径：上传没完成时 toDisk 给 null，自动保存就等一等。
    draftOf: (id) => image.toDisk(editor.bodyOf(id)),
    blockedReasonOf: (id) => image.blockedReason(editor.bodyOf(id)),
    savedOf: (id) => api.cache.getById(id)?.body,
    titleOf: (id) => api.cache.getById(id)?.title ?? "这篇笔记",
  });
  return { api, library, search, tagFilter, form, editor, image, workspace, autosave };
}

/** 跨工作区保留的控制面：启动状态、用户级外观偏好与设置弹窗。 */
export function createControl() {
  const api = createApi();
  return {
    api,
    boot: createBootStore({ bootState: api.bootState, pickRoot: api.pickRoot }),
    appearance: createAppearanceStore({
      getSettings: api.getSettings,
      updateSettings: api.updateSettings,
    }),
  };
}

export type Session = ReturnType<typeof createSession>;
export type Control = ReturnType<typeof createControl>;

export const FLUSH_FAILED_MESSAGE = "还有内容没保存好，先存好再试。";

/** 换库/解绑只碰当前会话的这三处；Session 结构上满足，单测可以传最小假对象。 */
export interface SwitchableSession {
  api: Pick<Api, "pickRoot" | "unbindRoot">;
  autosave: Pick<AutosaveStore, "flush" | "failure" | "dispose">;
  image: Pick<ImageStore, "dispose">;
}

export interface WorkspaceSwitchDeps {
  /** 操作开始时的当前会话；失败或取消时保持原样。 */
  current: SwitchableSession;
  boot: Pick<BootStore, "setRoot" | "clearRoot">;
  /** 成功后建新会话并交给 app.tsx 切换；调用方传 createSession，单测可注入。 */
  newSession(): Session;
  replaceSession(next: Session): void;
}

/** 切走前先 flush 当前会话；失败返回给用户看的原因，成功返回 null。 */
async function flushBeforeSwitch(
  autosave: Pick<AutosaveStore, "flush" | "failure">,
): Promise<string | null> {
  let saved: boolean;
  try {
    saved = await autosave.flush();
  } catch {
    saved = false;
  }
  if (saved) {
    return null;
  }
  return autosave.failure()?.message ?? FLUSH_FAILED_MESSAGE;
}

/** 先 dispose 旧会话再新建替换，旧缓存和在途请求不再被新库看见。 */
function replaceSessionOf(deps: WorkspaceSwitchDeps): void {
  deps.current.autosave.dispose();
  deps.current.image.dispose();
  deps.replaceSession(deps.newSession());
}

export async function changeWorkspace(
  deps: WorkspaceSwitchDeps,
): Promise<WorkspaceActionResult> {
  const failure = await flushBeforeSwitch(deps.current.autosave);
  if (failure !== null) {
    return { status: "failed", message: failure };
  }
  const outcome = await deps.current.api.pickRoot();
  if (!outcome.ok) {
    return { status: "failed", message: outcome.message };
  }
  if (outcome.data === null) {
    return { status: "cancelled" };
  }
  replaceSessionOf(deps);
  deps.boot.setRoot(outcome.data.path, outcome.data.recovered === true);
  return { status: "done" };
}

export async function unbindWorkspace(
  deps: WorkspaceSwitchDeps,
): Promise<WorkspaceActionResult> {
  const failure = await flushBeforeSwitch(deps.current.autosave);
  if (failure !== null) {
    return { status: "failed", message: failure };
  }
  const outcome = await deps.current.api.unbindRoot();
  if (!outcome.ok) {
    return { status: "failed", message: outcome.message };
  }
  replaceSessionOf(deps);
  deps.boot.clearRoot();
  return { status: "done" };
}
