/*
 * 根层会话编排：一个工作区的前端状态、跨工作区保留的控制面，
 * 以及换库/解绑时「先 flush、再切换或保留旧会话」的完整流程。
 * 只由 App.tsx 调用；不依赖 React，Node 单测直接注入假会话与 boot。
 */
import type { NoteCache } from "../api/cache.ts";
import { createApi } from "../api/index.ts";
import type { Api } from "../api/index.ts";
import { createAutosaveStore } from "../features/autosave/store.ts";
import type { AutosaveStore } from "../features/autosave/store.ts";
import { createBootStore } from "../features/boot/store.ts";
import type { BootStore } from "../features/boot/store.ts";
import { createEditorStore } from "../features/editor/store.ts";
import { createFormStore } from "../features/form/store.ts";
import { createImageStore } from "../features/image/store.ts";
import { bodyReferencesImage } from "../features/image/url.ts";
import type { ImageStore } from "../features/image/store.ts";
import { createFolderDialogStore } from "../features/library/folderDialog.ts";
import { createFolderPickerStore } from "../features/library/folderPicker.ts";
import { createClipboardStore } from "../features/library/clipboard.ts";
import { createLibraryStore } from "../features/library/store.ts";
import { createSelectionStore } from "../features/library/selection.ts";
import { createSearchStore } from "../features/search/store.ts";
import { createFontStore } from "../features/settings/fonts.ts";
import { createAppearanceStore } from "../features/settings/appearance.ts";
import { createEditorWidthStore } from "../features/settings/editorWidth.ts";
import { createProjectStore, type WorkspaceActionResult } from "../features/projects/store.ts";
import { createTagFilterStore } from "../features/tag-filter/store.ts";
import { createWorkspaceStore } from "../features/workspace/store.ts";
import { messageOf } from "../shared/errors.ts";
import { noteKey, parseNoteKey, targetOfNote } from "../shared/target.ts";
import type { Outcome } from "../shared/call.ts";
import type { Note, NoteRef } from "../shared/types.ts";

/** 封面读取的最小能力；测试注入假的，环境不支持时不传。 */
export type CoverFetcher = (url: string) => Promise<{
  ok: boolean;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

function coverFailure(): Outcome<string | null> {
  return { ok: false, code: 3003, message: messageOf(3003) };
}

/**
 * 把封面相对路径读成 base64 供另存 Create 一次提交；无封面时 data 为 null。
 * 有封面但读取失败/环境不支持必须返回失败，不能静默创建无封面新笔记。
 */
export async function coverDataOf(
  cover: string,
  coverUrl: (cover: string) => string,
  fetcher?: CoverFetcher | null,
): Promise<Outcome<string | null>> {
  if (cover === "") {
    return { ok: true, data: null };
  }
  if (cover.startsWith("data:")) {
    const comma = cover.indexOf(",");
    const data = comma < 0 ? "" : cover.slice(comma + 1);
    return data === "" ? coverFailure() : { ok: true, data };
  }
  const encode = typeof btoa === "function" ? btoa : null;
  let load: CoverFetcher | undefined;
  if (fetcher === null) {
    load = undefined;
  } else if (fetcher !== undefined) {
    load = fetcher;
  } else if (typeof fetch === "function") {
    load = (url) => fetch(url);
  }
  if (load === undefined || encode === null) {
    return coverFailure();
  }
  try {
    const response = await load(coverUrl(cover));
    if (!response.ok) {
      return coverFailure();
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0) {
      return coverFailure();
    }
    let binary = "";
    const chunk = 0x2000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return { ok: true, data: encode(binary) };
  } catch {
    return coverFailure();
  }
}

/** 重载磁盘：只接受请求路径的条目；同 id 别的路径不能拿来迁移当前草稿/页签。 */
export async function reloadDiskNote(
  cache: NoteCache,
  ref: NoteRef,
): Promise<Outcome<Note | null>> {
  const loaded = await cache.load(ref);
  if (!loaded.ok) {
    return { ok: false, code: loaded.code, message: loaded.message };
  }
  const entry = cache.getTarget(ref);
  if (!entry) return {ok:true,data:null};
  if (entry.body !== undefined) return {ok:true,data:entry};
  return cache.ensure ? cache.ensure(ref) : {ok:false,code:0,message:messageOf(undefined)};
}

/** 一个工作区的全部前端状态；换库/解绑时整组换新，旧的缓存与在途请求不再被新库看见。 */
export function createSession(gen = 0) {
  let autosaveRef: AutosaveStore | null = null;
  const api = createApi(gen, {
    hasConflict: (target) => autosaveRef?.hasConflict(noteKey(target)) ?? false,
    onConflict: (target, disk) => {
      autosaveRef?.reportConflict(target, 2004, disk);
    },
  });
  const library = createLibraryStore(api.cache, undefined, undefined, api.listFolders);
  const selection = createSelectionStore();
  const clipboard = createClipboardStore();
  const search = createSearchStore();
  const tagFilter = createTagFilterStore();
  const form = createFormStore(
    (input, dir) => (dir === "" ? api.create(input) : api.createIn(dir, input)),
    api.updateMeta,
    undefined,
    api.resolveTarget,
  );
  const folderDialog = createFolderDialogStore(api.createFolder);
  const folderPicker = createFolderPickerStore(api.createFolder);
  const editor = createEditorStore(api.cache, bodyReferencesImage);
  const image = createImageStore({
    saveImage: api.saveImage,
    resolveTarget: api.resolveTarget,
    targetValid: (target) => {
      const resolved = api.resolveTarget(target);
      return (
        resolved.id !== "" &&
        resolved.path !== "" &&
        Number.isFinite(resolved.baseMtime) &&
        resolved.baseMtime > 0 &&
        api.cache.confirmed({ id: resolved.id, path: resolved.path }) !== undefined
      );
    },
    previewReferenced: (previewUrl) => editor.usesImage(previewUrl),
  });
  const workspace = createWorkspaceStore();
  const autosave = createAutosaveStore({
    save: (target, body) => api.saveBody(target, body),
    // 落到磁盘的正文总是相对路径：上传没完成时 toDisk 给 null，自动保存就等一等。
    draftOf: (key) => {
      const ref = parseNoteKey(key);
      if (ref === null || (!editor.hasDraft(ref) && api.cache.confirmed(ref)?.body === undefined)) return null;
      return image.toDisk(editor.bodyOf(ref), ref.path);
    },
    blockedReasonOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? null : image.blockedReason(editor.bodyOf(ref));
    },
    blockedFailureOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? null : image.blockedFailure(editor.bodyOf(ref));
    },
    // 基线只认缓存里的确认副本，不拿仅供显示的乐观正文当已保存。
    savedOf: (key) => {
      const ref = parseNoteKey(key);
      return ref === null ? undefined : api.cache.confirmed(ref)?.body;
    },
    titleOf: (key) => {
      const ref = parseNoteKey(key);
      if (ref === null) {
        return "这篇笔记";
      }
      const note = api.cache.confirmed(ref) ?? api.cache.getTarget(ref);
      return note?.title ?? "这篇笔记";
    },
    createCopy: async (key, body) => {
      const ref = parseNoteKey(key);
      const note = ref === null ? undefined : (api.cache.confirmed(ref) ?? api.cache.getTarget(ref));
      if (note === undefined) {
        return { ok: false, code: 1001, message: messageOf(1001) };
      }
      const cover = await coverDataOf(note.cover ?? "", image.coverUrl);
      if (!cover.ok) {
        return { ok: false, code: cover.code, message: cover.message };
      }
      return api.create({
        title: note.title,
        tags: [...note.tags],
        ...(cover.data === null ? {} : { cover: { data: cover.data } }),
        body,
      });
    },
    reloadDisk: (key) => {
      const ref = parseNoteKey(key);
      if (ref === null) {
        return Promise.resolve({ ok: false, code: 0, message: messageOf(undefined) });
      }
      return reloadDiskNote(api.cache, ref);
    },
    migrateSavedAs: (previous, created) => {
      const prevRef = { id: previous.id, path: previous.path };
      const nextRef = { id: created.id, path: created.path };
      // 另存后旧草稿里的图片任务归属新笔记，避免删除旧笔记取消新笔记的进行中任务。
      image.retarget(prevRef, targetOfNote(created));
      workspace.rename(prevRef, nextRef);
      editor.rename(prevRef, nextRef);
      workspace.open(nextRef);
      if (!editor.hasDraft(nextRef)) {
        editor.setBody(nextRef, image.toDisplay(created.body, nextRef.path));
      }
    },
    applyReloaded: (previous, note) => {
      const prevRef = { id: previous.id, path: previous.path };
      const nextRef = { id: note.id, path: note.path };
      if (prevRef.id !== nextRef.id || prevRef.path !== nextRef.path) {
        workspace.rename(prevRef, nextRef);
        editor.rename(prevRef, nextRef);
        image.forgetPath(prevRef.path);
      }
      editor.setBody(nextRef, image.toDisplay(note.body, nextRef.path));
    },
    applyDiscarded: (previous, latest) => {
      const prevRef = { id: previous.id, path: previous.path };
      // 放弃/缺失清理时先取消旧目标的图片任务：迟到的回包不能再往被弃用的草稿或已删除目标写。
      image.cancelTarget(prevRef);
      api.invalidateTargets(previous.id);
      if (latest === null) {
        // 文件已不存在：清掉副本/草稿/页签，不能从旧确认副本回填旧正文。
        image.forgetPath(prevRef.path);
        api.cache.remove(prevRef.path, prevRef.id);
        editor.forget(prevRef);
        workspace.close(noteKey(prevRef));
        return;
      }
      const nextRef = { id: latest.id, path: latest.path };
      if (nextRef.id !== prevRef.id || nextRef.path !== prevRef.path) {
        image.cancelTarget(nextRef);
        image.forgetPath(prevRef.path);
      }
      api.cache.add(latest);
      if (nextRef.id !== prevRef.id || nextRef.path !== prevRef.path) {
        api.cache.remove(prevRef.path, prevRef.id);
        workspace.rename(prevRef, nextRef);
        editor.rename(prevRef, nextRef);
      }
      editor.forget(nextRef);
      editor.setBody(nextRef, image.toDisplay(latest.body, nextRef.path));
    },
    locateDraft: (key) => {
      const ref = parseNoteKey(key);
      if (ref === null) {
        return false;
      }
      const note = api.cache.getTarget(ref) ?? api.cache.confirmed(ref);
      if (note === undefined) {
        return false;
      }
      workspace.open(ref);
      if (note.body !== undefined && !editor.hasDraft(ref)) {
        editor.setBody(ref, image.toDisplay(note.body, note.path));
      }
      return true;
    },
  });
  autosaveRef = autosave;
  return {
    api,
    library,
    selection,
    clipboard,
    search,
    tagFilter,
    form,
    folderDialog,
    folderPicker,
    editor,
    image,
    workspace,
    autosave,
  };
}

/** 跨工作区保留的控制面：启动状态、用户级外观偏好与设置弹窗。 */
export function createControl(reportFailure: Parameters<typeof createProjectStore>[1]) {
  const api = createApi();
  return {
    api,
    boot: createBootStore({
      bootState: api.bootState,
      pickRoot: api.pickRoot,
      retryPendingRoot: api.retryPendingRoot,
      reportFailure,
    }),
    projects: createProjectStore(api, reportFailure),
    fonts: createFontStore(api),
    editorWidth: createEditorWidthStore({
      getEditorWidth: api.getEditorWidth,
      updateEditorWidth: api.updateEditorWidth,
      onError: (failure) => reportFailure("编辑器宽度没能保存", failure),
    }),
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
  api: Pick<Api, "pickRoot" | "unbindRoot" | "dispose">;
  autosave: Pick<AutosaveStore, "flush" | "failure" | "dispose">;
  image: Pick<ImageStore, "dispose">;
}

export interface WorkspaceSwitchDeps {
  /** 操作开始时的当前会话；失败或取消时保持原样。 */
  current: SwitchableSession;
  boot: Pick<BootStore, "setRoot" | "clearRoot" | "refreshPending">;
  /** 成功后按新库代际建新会话并交给 App.tsx 切换；调用方传 createSession，单测可注入。 */
  newSession(gen: number): Session;
  replaceSession(next: Session): void;
}

/** 刷新失败由 boot store 统一通过失败出口提示；异常不能把换库/解绑结果改写成失败。 */
async function refreshBootPending(
  boot: Pick<BootStore, "refreshPending">,
): Promise<void> {
  try {
    await boot.refreshPending();
  } catch {
    // 保留原操作结果，旧 pending 与错误已由 boot store 处理。
  }
}

/** 切走前先 flush 当前会话；失败返回给用户看的原因与错误码，成功返回 null。 */
async function flushBeforeSwitch(
  autosave: Pick<AutosaveStore, "flush" | "failure">,
): Promise<{ code: number; message: string } | null> {
  let saved: boolean;
  try {
    saved = await autosave.flush();
  } catch {
    saved = false;
  }
  if (saved) {
    return null;
  }
  const failure = autosave.failure();
  return failure === null
    ? { code: 0, message: FLUSH_FAILED_MESSAGE }
    : { code: failure.code, message: failure.message };
}

/** 成功切换后先 dispose 旧会话再按新代际新建替换，旧缓存和在途请求不再被新库看见。 */
function replaceSessionOf(deps: WorkspaceSwitchDeps, gen: number): void {
  deps.current.api.dispose();
  deps.current.autosave.dispose();
  deps.current.image.dispose();
  deps.replaceSession(deps.newSession(gen));
}

export async function changeWorkspace(
  deps: WorkspaceSwitchDeps,
  open: Api["pickRoot"] = deps.current.api.pickRoot,
): Promise<WorkspaceActionResult> {
  const failure = await flushBeforeSwitch(deps.current.autosave);
  if (failure !== null) {
    return { status: "failed", ...failure };
  }
  const outcome = await open();
  if (!outcome.ok) {
    await refreshBootPending(deps.boot);
    return { status: "failed", code: outcome.code, message: outcome.message };
  }
  if (outcome.data === null) {
    return { status: "cancelled" };
  }
  replaceSessionOf(deps, outcome.data.gen);
  deps.boot.setRoot(outcome.data.path, outcome.data.gen, outcome.data.recovered === true);
  await refreshBootPending(deps.boot);
  return { status: "done" };
}

export async function unbindWorkspace(
  deps: WorkspaceSwitchDeps,
): Promise<WorkspaceActionResult> {
  const failure = await flushBeforeSwitch(deps.current.autosave);
  if (failure !== null) {
    return { status: "failed", ...failure };
  }
  const outcome = await deps.current.api.unbindRoot();
  if (!outcome.ok) {
    return { status: "failed", code: outcome.code, message: outcome.message };
  }
  replaceSessionOf(deps, 0);
  deps.boot.clearRoot();
  await refreshBootPending(deps.boot);
  return { status: "done" };
}
