import type { Outcome } from "../shared/call.ts";
import { messageOf } from "../shared/errors.ts";
import { noteOf } from "../shared/note.ts";
import type {
  CopiedFolder,
  CopyItemsData,
  CopyItemsInput,
  CreateFolderData,
  CreateFolderInput,
  CreateInInput,
  DeleteItemsData,
  DeleteItemsInput,
  DeleteItemTarget,
  DeletedItem,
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
  PrecheckItem,
  PrecheckItemsData,
  PrecheckItemsInput,
  RenameFolderData,
  RenameFolderInput,
  RevealItemInput,
} from "../shared/types.ts";
import type { NoteCache } from "./cache.ts";
import type { CreateInput } from "./mutation.ts";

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

function validNoteTarget(target: unknown): target is NoteTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<NoteTarget>;
  return (
    typeof item.id === "string" &&
    item.id !== "" &&
    typeof item.path === "string" &&
    item.path !== "" &&
    typeof item.baseMtime === "number" &&
    Number.isFinite(item.baseMtime) &&
    item.baseMtime > 0
  );
}

function validItemTarget(target: unknown): target is ItemTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<ItemTarget>;
  if (item.kind === "folder") {
    return (
      validRelPath(item.path) &&
      (item.id === undefined || item.id === "") &&
      (item.baseMtime === undefined || item.baseMtime === 0) &&
      (item.fingerprint === undefined ||
        (typeof item.fingerprint === "string" && item.fingerprint !== ""))
    );
  }
  if (item.kind !== undefined) {
    return false;
  }
  return validNoteTarget(target) && item.fingerprint === undefined;
}

function itemTargetsOf(
  targets: readonly ItemTarget[],
  requireFolderFingerprint: boolean,
): ItemTarget[] | null {
  if (!Array.isArray(targets) || targets.length === 0) {
    return null;
  }
  const out: ItemTarget[] = [];
  for (const target of targets) {
    if (!validItemTarget(target)) {
      return null;
    }
    if (target.kind === "folder") {
      if (requireFolderFingerprint && (target.fingerprint === undefined || target.fingerprint === "")) {
        return null;
      }
      out.push(
        target.fingerprint === undefined
          ? { kind: "folder", path: target.path }
          : { kind: "folder", path: target.path, fingerprint: target.fingerprint },
      );
      continue;
    }
    out.push({ id: target.id!, path: target.path, baseMtime: target.baseMtime! });
  }
  return out;
}

function validStringArray(value: unknown, relativePaths: boolean): value is string[] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        typeof entry === "string" && entry !== "" && (!relativePaths || validRelPath(entry)),
    )
  );
}

function precheckItemsOf(data: unknown): PrecheckItemsData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = data as { items?: unknown; conflicts?: unknown; referencedBy?: unknown };
  if (!Array.isArray(raw.items)) {
    return null;
  }
  const items: PrecheckItem[] = [];
  for (const entry of raw.items) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "note" && kind !== "folder") {
      return null;
    }
    if (typeof item.path !== "string" || !validRelPath(item.path)) {
      return null;
    }
    if (typeof item.target !== "string" || !validRelPath(item.target)) {
      return null;
    }
    if (typeof item.notes !== "number" || !Number.isInteger(item.notes) || item.notes < 0) {
      return null;
    }
    if (item.noop !== undefined && typeof item.noop !== "boolean") {
      return null;
    }
    if (item.conflict !== undefined && typeof item.conflict !== "boolean") {
      return null;
    }
    if (item.id !== undefined && typeof item.id !== "string") {
      return null;
    }
    if (
      item.otherFiles !== undefined &&
      (typeof item.otherFiles !== "number" ||
        !Number.isInteger(item.otherFiles) ||
        item.otherFiles < 0)
    ) {
      return null;
    }
    if (
      item.subfolders !== undefined &&
      (typeof item.subfolders !== "number" ||
        !Number.isInteger(item.subfolders) ||
        item.subfolders < 0)
    ) {
      return null;
    }
    if (item.unresolved !== undefined && !validStringArray(item.unresolved, true)) {
      return null;
    }
    if (kind === "folder") {
      if (typeof item.fingerprint !== "string" || item.fingerprint === "") {
        return null;
      }
    } else if (item.fingerprint !== undefined) {
      return null;
    }
    const parsed: PrecheckItem = {
      kind,
      path: item.path,
      target: item.target,
      notes: item.notes,
    };
    if (typeof item.id === "string") {
      parsed.id = item.id;
    }
    if (item.noop === true) {
      parsed.noop = true;
    }
    if (item.conflict === true) {
      parsed.conflict = true;
    }
    if (typeof item.otherFiles === "number") {
      parsed.otherFiles = item.otherFiles;
    }
    if (typeof item.subfolders === "number") {
      parsed.subfolders = item.subfolders;
    }
    if (typeof item.fingerprint === "string") {
      parsed.fingerprint = item.fingerprint;
    }
    if (Array.isArray(item.unresolved)) {
      parsed.unresolved = [...item.unresolved];
    }
    items.push(parsed);
  }
  const result: PrecheckItemsData = { items };
  if (raw.conflicts !== undefined) {
    if (!validStringArray(raw.conflicts, true)) {
      return null;
    }
    result.conflicts = [...raw.conflicts];
  }
  if (raw.referencedBy !== undefined) {
    if (!validStringArray(raw.referencedBy, true)) {
      return null;
    }
    result.referencedBy = [...raw.referencedBy];
  }
  return result;
}

function movedItemsOf(data: unknown): MovedItem[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { moved?: unknown }).moved;
  if (!Array.isArray(raw)) {
    return null;
  }
  const moved: MovedItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Record<string, unknown>;
    const kind = item.kind;
    if (kind !== "note" && kind !== "folder") {
      return null;
    }
    if (typeof item.from !== "string" || !validRelPath(item.from)) {
      return null;
    }
    if (typeof item.to !== "string" || !validRelPath(item.to)) {
      return null;
    }
    if (item.noop !== undefined && typeof item.noop !== "boolean") {
      return null;
    }
    const noop = item.noop === true;
    if (noop && item.from !== item.to) {
      return null;
    }
    if (kind === "folder") {
      if ((item.id !== undefined && item.id !== "") || item.note !== undefined) {
        return null;
      }
      moved.push(
        noop
          ? { kind, from: item.from, to: item.to, noop: true }
          : { kind, from: item.from, to: item.to },
      );
      continue;
    }
    if (typeof item.id !== "string" || item.id === "") {
      return null;
    }
    const note = noteOf(item.note);
    if (note === null || note.id !== item.id || note.path !== item.to) {
      return null;
    }
    const parsed: MovedItem = { kind, id: item.id, from: item.from, to: item.to, note };
    if (noop) {
      parsed.noop = true;
    }
    moved.push(parsed);
  }
  return moved;
}

function copiedFoldersOf(data: unknown): CopiedFolder[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { folders?: unknown }).folders;
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    return null;
  }
  const folders: CopiedFolder[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const folder = entry as Partial<CopiedFolder>;
    if (
      typeof folder.from !== "string" ||
      !validRelPath(folder.from) ||
      typeof folder.to !== "string" ||
      !validRelPath(folder.to)
    ) {
      return null;
    }
    folders.push({ from: folder.from, to: folder.to });
  }
  return folders;
}

function validDeleteTarget(target: unknown): target is DeleteItemTarget {
  if (target === null || typeof target !== "object") {
    return false;
  }
  const item = target as Partial<DeleteItemTarget>;
  if (item.kind === "folder") {
    return (
      validRelPath(item.path) &&
      typeof item.fingerprint === "string" &&
      item.fingerprint !== "" &&
      (item.id === undefined || item.id === "") &&
      (item.baseMtime === undefined || item.baseMtime === 0)
    );
  }
  if (item.kind !== undefined) {
    return false;
  }
  return validNoteTarget(target) && item.fingerprint === undefined;
}

function targetKey(id: string, path: string): string {
  return `${path}\u0000${id}`;
}

function validGen(gen: number): boolean {
  return Number.isFinite(gen) && gen > 0;
}

/** 库根相对目录/文件路径：非空、正斜杠分段、无越界段、无协议或控制字符。 */
function validRelPath(value: unknown): value is string {
  if (
    typeof value !== "string" ||
    value === "" ||
    value.includes("\\") ||
    value.startsWith("/") ||
    value.endsWith("/")
  ) {
    return false;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return false;
  }
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) {
      return false;
    }
  }
  return value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/** 目录参数：空串或 "." 表示库根，其余必须是合法相对路径；非法返回 null。 */
function folderPathArg(value: unknown): string | null {
  if (value === "" || value === ".") {
    return "";
  }
  return validRelPath(value) ? value : null;
}

function foldersOf(data: unknown): string[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { dirs?: unknown }).dirs;
  if (!Array.isArray(raw)) {
    return null;
  }
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!validRelPath(entry) || seen.has(entry)) {
      return null;
    }
    seen.add(entry);
    dirs.push(entry);
  }
  return dirs;
}

function createdFolderOf(data: unknown): CreateFolderData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const path = (data as { path?: unknown }).path;
  return validRelPath(path) ? { path } : null;
}

function inspectFolderOf(data: unknown): InspectFolderData | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const { notes, otherFiles, subfolders, fingerprint } = data as {
    notes?: unknown;
    otherFiles?: unknown;
    subfolders?: unknown;
    fingerprint?: unknown;
  };
  if (
    typeof notes !== "number" ||
    !Number.isInteger(notes) ||
    notes < 0 ||
    typeof otherFiles !== "number" ||
    !Number.isInteger(otherFiles) ||
    otherFiles < 0 ||
    typeof subfolders !== "number" ||
    !Number.isInteger(subfolders) ||
    subfolders < 0 ||
    typeof fingerprint !== "string" ||
    fingerprint === ""
  ) {
    return null;
  }
  return { notes, otherFiles, subfolders, fingerprint };
}

function validCreateInput(value: unknown): value is CreateInput {
  if (value === null || typeof value !== "object") {
    return false;
  }
  const input = value as Partial<CreateInput>;
  if (
    typeof input.title !== "string" ||
    !Array.isArray(input.tags) ||
    !input.tags.every((tag) => typeof tag === "string")
  ) {
    return false;
  }
  if (input.cover !== undefined) {
    if (
      input.cover === null ||
      typeof input.cover !== "object" ||
      typeof input.cover.data !== "string"
    ) {
      return false;
    }
  }
  return input.body === undefined || typeof input.body === "string";
}

/**
 * 校验并去重请求目标：同一 (id, path) 只保留第一条，证据不一致按非法输入拒绝；
 * 返回新对象数组，调用方后续不会改到调用方持有的目标快照。
 */
function uniqueTargets(targets: readonly NoteTarget[]): NoteTarget[] | null {
  if (!Array.isArray(targets)) {
    return null;
  }
  const seen = new Map<string, NoteTarget>();
  const unique: NoteTarget[] = [];
  for (const target of targets) {
    if (!validNoteTarget(target)) {
      return null;
    }
    const key = targetKey(target.id, target.path);
    const existing = seen.get(key);
    if (existing !== undefined) {
      if (existing.baseMtime !== target.baseMtime) {
        return null;
      }
      continue;
    }
    const item: NoteTarget = {
      id: target.id,
      path: target.path,
      baseMtime: target.baseMtime,
    };
    seen.set(key, item);
    unique.push(item);
  }
  return unique;
}

function notesOf(data: unknown): Note[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { notes?: unknown }).notes;
  if (!Array.isArray(raw)) {
    return null;
  }
  const notes: Note[] = [];
  for (const entry of raw) {
    const note = noteOf(entry);
    if (note === null) {
      return null;
    }
    notes.push(note);
  }
  return notes;
}

function pathWithinFolder(child: string, folder: string): boolean {
  return child.length > folder.length && child.startsWith(`${folder}/`);
}

/** 成功响应必须只包含请求过的目标；形状不对或夹带别的对象都按畸形失败，不碰副本。 */
function deletedOf(
  data: unknown,
  requestedNotes: ReadonlySet<string>,
  requestedFolders: ReadonlySet<string>,
): DeletedItem[] | null {
  if (data === null || typeof data !== "object") {
    return null;
  }
  const raw = (data as { deleted?: unknown }).deleted;
  if (!Array.isArray(raw)) {
    return null;
  }
  const deleted: DeletedItem[] = [];
  for (const entry of raw) {
    if (entry === null || typeof entry !== "object") {
      return null;
    }
    const item = entry as Partial<DeletedItem>;
    if (item.kind === "folder") {
      if (
        typeof item.id !== "string" ||
        item.id !== "" ||
        typeof item.path !== "string" ||
        item.path === "" ||
        !requestedFolders.has(item.path)
      ) {
        return null;
      }
      deleted.push({ id: "", path: item.path, kind: "folder" });
      continue;
    }
    if (item.kind !== undefined) {
      return null;
    }
    if (
      typeof item.id !== "string" ||
      item.id === "" ||
      typeof item.path !== "string" ||
      item.path === "" ||
      !requestedNotes.has(targetKey(item.id, item.path))
    ) {
      return null;
    }
    for (const folder of requestedFolders) {
      if (pathWithinFolder(item.path, folder)) {
        return null;
      }
    }
    deleted.push({ id: item.id, path: item.path });
  }
  return deleted;
}

/** 复制响应必须是每个源目标对应的新身份与新路径，且彼此不重复、不占用源对象。 */
function duplicatedNotesOf(
  data: unknown,
  requested: readonly NoteTarget[],
): Note[] | null {
  const notes = notesOf(data);
  if (notes === null || notes.length !== requested.length) {
    return null;
  }
  const sourceIds = new Set(requested.map((target) => target.id));
  const sourcePaths = new Set(requested.map((target) => target.path));
  const newIds = new Set<string>();
  const newPaths = new Set<string>();
  for (const note of notes) {
    if (
      note.id === "" ||
      note.path === "" ||
      sourceIds.has(note.id) ||
      sourcePaths.has(note.path) ||
      newIds.has(note.id) ||
      newPaths.has(note.path)
    ) {
      return null;
    }
    newIds.add(note.id);
    newPaths.add(note.path);
  }
  return notes;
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
