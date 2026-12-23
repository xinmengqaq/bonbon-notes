import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteOf } from "../shared/note.ts";
import type {
  CopyItemsData,
  CopyItemsInput,
  CreateFolderData,
  CreateFolderInput,
  CreateInInput,
  DeleteItemsData,
  DeleteItemsInput,
  DeleteItemTarget,
  DuplicateItemsData,
  DuplicateItemsInput,
  InspectFolderData,
  InspectFolderInput,
  ItemTarget,
  ListFoldersData,
  ListFoldersInput,
  MoveItemsData,
  MoveItemsInput,
  MovedItem,
  Note,
  NoteTarget,
  OpenWorkspaceFolderInput,
  PrecheckItemsData,
  PrecheckItemsInput,
  RenameFolderData,
  RenameFolderInput,
  RevealItemInput,
} from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";
import type { CreateInput } from "./mutation.ts";
import {
  validGen,
  folderPathArg,
  validCreateInput,
  validRelPath,
  validDeleteTarget,
  targetKey,
  uniqueTargets,
  itemTargetsOf,
} from "./directory-targets.ts";
import {
  foldersOf,
  createdFolderOf,
  inspectFolderOf,
  deletedOf,
  pathWithinFolder,
  duplicatedNotesOf,
  precheckItemsOf,
  movedItemsOf,
  copiedFoldersOf,
  notesOf,
} from "./directory-parse.ts";

/** 目录入口的桥；api/index.ts 传生成的 Service，测试传假的。 */
export interface DirectoryRequests {
  revealItem(input: RevealItemInput): Promise<Outcome<unknown>>;
  openWorkspaceFolder(input: OpenWorkspaceFolderInput): Promise<Outcome<unknown>>;
  listFolders(input: ListFoldersInput): Promise<Outcome<unknown>>;
  createFolder(input: CreateFolderInput): Promise<Outcome<unknown>>;
  createIn(input: CreateInInput): Promise<Outcome<unknown>>;
  inspectFolder(input: InspectFolderInput): Promise<Outcome<unknown>>;
  deleteItems(input: DeleteItemsInput): Promise<Outcome<unknown>>;
  duplicateItems(input: DuplicateItemsInput): Promise<Outcome<unknown>>;
  precheckItems(input: PrecheckItemsInput): Promise<Outcome<unknown>>;
  moveItems(input: MoveItemsInput): Promise<Outcome<unknown>>;
  copyItems(input: CopyItemsInput): Promise<Outcome<unknown>>;
  renameFolder(input: RenameFolderInput): Promise<Outcome<unknown>>;
}

/** 写操作成功后要同步的本地状态：笔记副本与写队列的本地成功目标映射。 */
export interface DirectoryDeps {
  cache: Pick<NoteCache, "remove" | "add" | "rename" | "all">;
  /** 只清这些路径对应的本地目标映射；同 id 的其他路径不受影响。 */
  invalidateTargets(paths: readonly string[]): void;
}

export interface DirectoryActions {
  /** 在系统文件管理器中定位库内对象；捕获发起时库代际。 */
  revealItem(path: string): Promise<Outcome<null>>;
  /** 打开当前工作区根目录；捕获发起时库代际。 */
  openWorkspaceFolder(): Promise<Outcome<null>>;
  /** 取可信目录枚举；捕获发起时库代际并校验目录列表形状。 */
  listFolders(): Promise<Outcome<ListFoldersData>>;
  /** 新建空文件夹：捕获发起时库代际并校验返回的相对路径；成功后由根层重取目录列表。 */
  createFolder(parent: string, name: string): Promise<Outcome<CreateFolderData>>;
  /** 在指定目录新建笔记：捕获发起时库代际，校验响应后把新笔记加入副本；失败不动副本。 */
  createIn(dir: string, input: CreateInput): Promise<Outcome<Note>>;
  /** 读取文件夹三类数量与内容指纹；捕获发起时库代际并校验响应，只读不碰副本。 */
  inspectFolder(path: string): Promise<Outcome<InspectFolderData>>;
  /** 批量删除笔记或文件夹：捕获发起时库代际，校验响应后更新副本；失败不动副本。 */
  deleteItems(targets: readonly DeleteItemTarget[]): Promise<Outcome<DeleteItemsData>>;
  /** 批量复制：捕获发起时库代际，校验响应后把新副本按路径插入；失败不动副本。 */
  duplicateItems(targets: readonly NoteTarget[]): Promise<Outcome<DuplicateItemsData>>;
  /** 只读预检移动或复制：捕获发起时库代际并校验预检响应，不碰副本。 */
  precheckItems(
    op: "move" | "copy",
    dest: string,
    targets: readonly ItemTarget[],
  ): Promise<Outcome<PrecheckItemsData>>;
  /** 移动笔记或文件夹：捕获发起时库代际，成功后按旧路径→新路径迁移副本与本地目标映射。 */
  moveItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<MoveItemsData>>;
  /** 复制笔记或文件夹：捕获发起时库代际，成功后把新笔记副本按路径插入并失效目标映射。 */
  copyItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<CopyItemsData>>;
  /** 重命名文件夹：捕获发起时库代际，成功后按返回结果迁移夹内笔记副本与本地目标映射。 */
  renameFolder(path: string, name: string, fingerprint: string): Promise<Outcome<RenameFolderData>>;
}

function failure<T>(): Outcome<T> {
  return { ok: false, code: 0, message: messageOf(undefined) };
}

/** 两个只读入口都返回 Unit：只接受无 data 的成功响应，畸形响应按失败处理。 */
function unitOutcome(outcome: Outcome<unknown>): Outcome<null> {
  if (!outcome.ok) {
    return outcome;
  }
  if (outcome.data !== null) {
    return failure();
  }
  return { ok: true, data: null };
}

/**
 * 目录动作：发起时捕获会话代际，响应回来时再核对；换库或解绑后的迟到回包丢弃。
 * 写入口只在成功后按响应更新本地状态；失败不动副本与写队列映射。
 */
export function createDirectory(
  requests: DirectoryRequests,
  deps: DirectoryDeps,
  currentGen: () => number = () => 1,
): DirectoryActions {
  async function run(
    requestGen: number,
    request: () => Promise<Outcome<unknown>>,
  ): Promise<Outcome<unknown>> {
    let outcome: Outcome<unknown>;
    try {
      outcome = await request();
    } catch {
      return failure();
    }
    if (requestGen !== currentGen()) {
      return failure();
    }
    return outcome;
  }

  function applyMoved(moved: readonly MovedItem[]): void {
    const invalidated: string[] = [];
    for (const item of moved) {
      if (item.kind !== "note" || item.note === undefined) {
        continue;
      }
      deps.cache.rename(item.from, item.note);
      invalidated.push(item.from, item.to);
    }
    if (invalidated.length > 0) {
      deps.invalidateTargets(invalidated);
    }
  }

  return {
    async revealItem(path) {
      const requestGen = currentGen();
      if (
        typeof path !== "string" ||
        path === "" ||
        !Number.isFinite(requestGen) ||
        requestGen <= 0
      ) {
        return failure();
      }
      return unitOutcome(await run(requestGen, () => requests.revealItem({ path, gen: requestGen })));
    },

    async openWorkspaceFolder() {
      const requestGen = currentGen();
      if (!Number.isFinite(requestGen) || requestGen <= 0) {
        return failure();
      }
      return unitOutcome(
        await run(requestGen, () => requests.openWorkspaceFolder({ gen: requestGen })),
      );
    },

    async listFolders() {
      const requestGen = currentGen();
      if (!validGen(requestGen)) {
        return failure();
      }
      const outcome = await run(requestGen, () => requests.listFolders({ gen: requestGen }));
      if (!outcome.ok) {
        return outcome;
      }
      const dirs = foldersOf(outcome.data);
      if (dirs === null) {
        return failure();
      }
      return { ok: true, data: { dirs } };
    },

    async createFolder(parent, name) {
      const requestGen = currentGen();
      const resolvedParent = folderPathArg(parent);
      if (!validGen(requestGen) || resolvedParent === null || typeof name !== "string") {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.createFolder({ parent: resolvedParent, name, gen: requestGen }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const data = createdFolderOf(outcome.data);
      if (data === null) {
        return failure();
      }
      return { ok: true, data };
    },

    async createIn(dir, input) {
      const requestGen = currentGen();
      const resolvedDir = folderPathArg(dir);
      if (!validGen(requestGen) || resolvedDir === null || !validCreateInput(input)) {
        return failure();
      }
      const request: CreateInInput = {
        dir: resolvedDir,
        title: input.title,
        tags: [...input.tags],
        gen: requestGen,
        ...(input.cover === undefined ? {} : { cover: { data: input.cover.data } }),
        ...(input.body === undefined ? {} : { body: input.body }),
      };
      const outcome = await run(requestGen, () => requests.createIn(request));
      if (!outcome.ok) {
        return outcome;
      }
      const note = noteOf(outcome.data);
      if (note === null || note.id === "" || !validRelPath(note.path)) {
        return failure();
      }
      deps.cache.add(note);
      deps.invalidateTargets([note.path]);
      return { ok: true, data: note };
    },

    async inspectFolder(path) {
      const requestGen = currentGen();
      if (!validGen(requestGen) || !validRelPath(path)) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.inspectFolder({ path, gen: requestGen }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const data = inspectFolderOf(outcome.data);
      if (data === null) {
        return failure();
      }
      return { ok: true, data };
    },

    async deleteItems(targets) {
      const requestGen = currentGen();
      if (
        !validGen(requestGen) ||
        !Array.isArray(targets) ||
        targets.length === 0 ||
        !targets.every(validDeleteTarget)
      ) {
        return failure();
      }
      const items: DeleteItemTarget[] = targets.map((target) =>
        target.kind === "folder"
          ? { kind: "folder", path: target.path, fingerprint: target.fingerprint! }
          : { id: target.id!, path: target.path, baseMtime: target.baseMtime! },
      );
      const requestedNotes = new Set<string>();
      const requestedFolders = new Set<string>();
      for (const item of items) {
        if (item.kind === "folder") {
          requestedFolders.add(item.path);
        } else {
          requestedNotes.add(targetKey(item.id!, item.path));
        }
      }
      const outcome = await run(requestGen, () =>
        requests.deleteItems({ gen: requestGen, items }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const deleted = deletedOf(outcome.data, requestedNotes, requestedFolders);
      if (deleted === null) {
        return failure();
      }
      const invalidated: string[] = [];
      for (const item of deleted) {
        if (item.kind === "folder") {
          for (const note of deps.cache.all()) {
            if (!pathWithinFolder(note.path, item.path)) {
              continue;
            }
            deps.cache.remove(note.path, note.id);
            invalidated.push(note.path);
          }
          continue;
        }
        deps.cache.remove(item.path, item.id);
        invalidated.push(item.path);
      }
      if (invalidated.length > 0) {
        deps.invalidateTargets(invalidated);
      }
      return { ok: true, data: { deleted } };
    },

    async duplicateItems(targets) {
      const requestGen = currentGen();
      const items = uniqueTargets(targets);
      if (!validGen(requestGen) || items === null || items.length === 0) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.duplicateItems({ gen: requestGen, items }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const notes = duplicatedNotesOf(outcome.data, items);
      if (notes === null) {
        return failure();
      }
      for (const note of notes) {
        deps.cache.add(note);
      }
      deps.invalidateTargets(notes.map((note) => note.path));
      return { ok: true, data: { notes } };
    },

    async precheckItems(op, dest, targets) {
      const requestGen = currentGen();
      const resolvedDest = folderPathArg(dest);
      const items = itemTargetsOf(targets, false);
      if (
        !validGen(requestGen) ||
        (op !== "move" && op !== "copy") ||
        resolvedDest === null ||
        items === null
      ) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.precheckItems({ gen: requestGen, op, dest: resolvedDest, items }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const data = precheckItemsOf(outcome.data);
      if (data === null) {
        return failure();
      }
      return { ok: true, data };
    },

    async moveItems(dest, targets) {
      const requestGen = currentGen();
      const resolvedDest = folderPathArg(dest);
      const items = itemTargetsOf(targets, true);
      if (!validGen(requestGen) || resolvedDest === null || items === null) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.moveItems({ gen: requestGen, dest: resolvedDest, items }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const moved = movedItemsOf(outcome.data);
      if (moved === null || moved.length === 0) {
        return failure();
      }
      applyMoved(moved);
      return { ok: true, data: { moved } };
    },

    async copyItems(dest, targets) {
      const requestGen = currentGen();
      const resolvedDest = folderPathArg(dest);
      const items = itemTargetsOf(targets, false);
      if (!validGen(requestGen) || resolvedDest === null || items === null) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.copyItems({ gen: requestGen, dest: resolvedDest, items }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const folders = copiedFoldersOf(outcome.data);
      const notes = notesOf(outcome.data);
      if (
        folders === null ||
        notes === null ||
        notes.some((note) => note.id === "" || !validRelPath(note.path)) ||
        (folders.length === 0 && notes.length === 0)
      ) {
        return failure();
      }
      for (const note of notes) {
        deps.cache.add(note);
      }
      if (notes.length > 0) {
        deps.invalidateTargets(notes.map((note) => note.path));
      }
      const data: CopyItemsData = folders.length > 0 ? { folders, notes } : { notes };
      return { ok: true, data };
    },

    async renameFolder(path, name, fingerprint) {
      const requestGen = currentGen();
      if (
        !validGen(requestGen) ||
        !validRelPath(path) ||
        typeof name !== "string" ||
        typeof fingerprint !== "string" ||
        fingerprint === ""
      ) {
        return failure();
      }
      const outcome = await run(requestGen, () =>
        requests.renameFolder({ path, name, fingerprint, gen: requestGen }),
      );
      if (!outcome.ok) {
        return outcome;
      }
      const moved = movedItemsOf(outcome.data);
      if (moved === null || moved.length === 0 || moved[0]!.kind !== "folder") {
        return failure();
      }
      applyMoved(moved);
      return { ok: true, data: { moved } };
    },
  };
}
