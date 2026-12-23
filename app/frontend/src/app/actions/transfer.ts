import type { NoteCache } from "../../api/cache.ts";
import type { AutosaveStore } from "../../features/autosave/store.ts";
import { folderSelectionItem, noteSelectionItem } from "../../features/library/selection.ts";
import type { SelectionItem } from "../../features/library/selection.ts";
import {
  precheckProblemsOf,
  transferFailureTitle,
  transferTargetsOf,
} from "../../features/library/transfer.ts";
import type { TransferOp } from "../../features/library/transfer.ts";
import type { Failed, Outcome } from "../../shared/call.ts";
import {
  copyItemsMessageOf,
  messageOf,
  moveItemsMessageOf,
  transferPrecheckBlocked,
} from "../../shared/errors.ts";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type {
  CopyItemsData,
  ItemTarget,
  MoveItemsData,
  MovedItem,
  NoteRef,
  NoteTarget,
  PrecheckItemsData,
} from "../../shared/types.ts";
import type { FlushedTarget } from "./batch-save.ts";
import { flushAffectedTargets, pathWithinFolder } from "./batch-save.ts";

export interface TransferPlan {
  readonly op: TransferOp;
  readonly dest: string;
  /** 发起时捕获的选择签名；预检、确认与提交前核对未变。 */
  readonly signature: string;
  readonly selection: readonly SelectionItem[];
  readonly precheck: PrecheckItemsData;
}

function transferMissingMessage(op: TransferOp): string {
  return op === "move" ? moveItemsMessageOf(1001) : copyItemsMessageOf(1001);
}

function transferTitleOf(op: TransferOp): string {
  return op === "move" ? "没能移动选中的对象" : "没能复制选中的对象";
}

export interface TransferPrecheckDeps {
  api: {
    precheckItems(
      op: "move" | "copy",
      dest: string,
      targets: readonly ItemTarget[],
    ): Promise<Outcome<PrecheckItemsData>>;
    cache: Pick<NoteCache, "getTarget">;
  };
  /** 会话、代际与选择签名是否仍是发起时的状态。 */
  isStillCurrent(): boolean;
}

export type TransferPrecheckOutcome =
  | { readonly kind: "ready"; readonly plan: TransferPlan }
  | { readonly kind: "noop"; readonly dest: string }
  | { readonly kind: "failed"; readonly title: string; readonly failure: Failed }
  | { readonly kind: "stale" };

/**
 * 移动/复制的只读预检：按归并后的选择向安全执行层取冲突、无需移动、引用与文件夹指纹；
 * 同名冲突、无法重定位引用、外部引用方一律阻止并带出路径，不覆盖也不跳过。
 */
export async function precheckTransfer(
  op: TransferOp,
  dest: string,
  selection: readonly SelectionItem[],
  signature: string,
  deps: TransferPrecheckDeps,
): Promise<TransferPrecheckOutcome> {
  const title = transferTitleOf(op);
  const resolved = transferTargetsOf(selection, (item) => {
    const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
    return note === undefined ? null : targetOfNote(note);
  });
  if (resolved.missing !== null || resolved.targets.length === 0) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: 1001, message: transferMissingMessage(op) },
    };
  }
  let outcome: Outcome<PrecheckItemsData>;
  try {
    outcome = await deps.api.precheckItems(op, dest, resolved.targets);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!outcome.ok) {
    return { kind: "failed", title, failure: outcome };
  }
  const precheck = outcome.data;
  const blocked = transferPrecheckBlocked(op, precheckProblemsOf(precheck));
  if (blocked !== null) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: blocked.code, message: blocked.message },
    };
  }
  if (precheck.items.length === 0) {
    return {
      kind: "failed",
      title,
      failure: { ok: false, code: 0, message: messageOf(undefined) },
    };
  }
  if (op === "move" && precheck.items.every((item) => item.noop === true)) {
    return { kind: "noop", dest };
  }
  return {
    kind: "ready",
    plan: { op, dest, signature, selection: [...selection], precheck },
  };
}

export interface TransferSubmitDeps {
  api: {
    precheckItems(
      op: "move" | "copy",
      dest: string,
      targets: readonly ItemTarget[],
    ): Promise<Outcome<PrecheckItemsData>>;
    moveItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<MoveItemsData>>;
    copyItems(dest: string, targets: readonly ItemTarget[]): Promise<Outcome<CopyItemsData>>;
    resolveTarget?(target: NoteTarget): NoteTarget;
    cache: Pick<NoteCache, "getTarget" | "all">;
  };
  autosave: Pick<AutosaveStore, "flushTarget">;
  isStillCurrent(): boolean;
  /** 2004 且含文件夹时是否重新预检并交回界面再次确认；拖拽直接执行时传 false，按失败交回。 */
  replanChanged?: boolean;
}

export type TransferSubmitOutcome =
  | { readonly kind: "moved"; readonly plan: TransferPlan; readonly data: MoveItemsData }
  | { readonly kind: "copied"; readonly plan: TransferPlan; readonly data: CopyItemsData }
  | { readonly kind: "changed"; readonly plan: TransferPlan }
  | {
      readonly kind: "flush-failed";
      readonly resolved: NoteTarget;
      readonly code: number;
      readonly message: string;
    }
  | { readonly kind: "failed"; readonly title: string; readonly failure: Failed }
  | { readonly kind: "stale" };

/**
 * 确认后的移动/复制提交：先等待所有受影响到已打开笔记保存（选中笔记、移动/复制文件夹内笔记），
 * 任一失败停下并带回篇名不发请求；全部通过后一次提交，文件夹项携带预检指纹、笔记项带最新版本。
 * 2004 且涉及文件夹时重新预检并交回界面带着新指纹再次确认；其余失败原样交回，不动关联状态。
 */
export async function submitTransfer(
  plan: TransferPlan,
  deps: TransferSubmitDeps,
): Promise<TransferSubmitOutcome> {
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  const items = plan.precheck.items;
  const failureTitle = transferFailureTitle(plan.op, items);
  const folders = items.filter((item) => item.kind === "folder");
  const noteItems = items.filter((item) => item.kind === "note");

  const affected: NoteTarget[] = [];
  const seen = new Set<string>();
  const addTarget = (target: NoteTarget): void => {
    const key = noteKey(target);
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    affected.push(target);
  };
  for (const item of noteItems) {
    if (item.id === undefined || item.id === "") {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
    if (note === undefined) {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    addTarget(targetOfNote(note));
  }
  if (folders.length > 0) {
    for (const note of deps.api.cache.all()) {
      if (folders.some((folder) => pathWithinFolder(note.path, folder.path))) {
        addTarget(targetOfNote(note));
      }
    }
  }

  let flushed: { ok: true; items: FlushedTarget[] } | {
    ok: false;
    resolved: NoteTarget;
    code: number;
    message: string;
  };
  if (affected.length === 0) {
    flushed = { ok: true, items: [] };
  } else {
    flushed = await flushAffectedTargets(affected, deps);
  }
  if (!flushed.ok) {
    return {
      kind: "flush-failed",
      resolved: flushed.resolved,
      code: flushed.code,
      message: flushed.message,
    };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }

  const latest = new Map<string, NoteTarget>();
  for (const entry of flushed.items) {
    latest.set(entry.key, entry.target);
    latest.set(noteKey(entry.resolved), entry.target);
    latest.set(noteKey(entry.target), entry.target);
  }

  const targets: ItemTarget[] = [];
  for (const item of items) {
    if (item.kind === "folder") {
      if (item.fingerprint === undefined || item.fingerprint === "") {
        return {
          kind: "failed",
          title: failureTitle,
          failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
        };
      }
      targets.push({ kind: "folder", path: item.path, fingerprint: item.fingerprint });
      continue;
    }
    if (item.id === undefined || item.id === "") {
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    let target = latest.get(noteKey({ id: item.id, path: item.path }));
    if (target === undefined) {
      const note = deps.api.cache.getTarget({ id: item.id, path: item.path });
      if (note === undefined) {
        return {
          kind: "failed",
          title: failureTitle,
          failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
        };
      }
      target = targetOfNote(note);
    }
    targets.push({ id: target.id, path: target.path, baseMtime: target.baseMtime });
  }

  let outcome: Outcome<MoveItemsData | CopyItemsData>;
  try {
    outcome =
      plan.op === "move"
        ? await deps.api.moveItems(plan.dest, targets)
        : await deps.api.copyItems(plan.dest, targets);
  } catch {
    outcome = { ok: false, code: 0, message: messageOf(undefined) };
  }
  if (!deps.isStillCurrent()) {
    return { kind: "stale" };
  }
  if (!outcome.ok) {
    if (outcome.code === 2004 && folders.length > 0 && deps.replanChanged !== false) {
      const replanned = await precheckTransfer(
        plan.op,
        plan.dest,
        plan.selection,
        plan.signature,
        {
          api: { precheckItems: deps.api.precheckItems, cache: deps.api.cache },
          isStillCurrent: deps.isStillCurrent,
        },
      );
      if (replanned.kind === "ready") {
        return { kind: "changed", plan: replanned.plan };
      }
      if (replanned.kind === "stale") {
        return { kind: "stale" };
      }
      if (replanned.kind === "failed") {
        return { kind: "failed", title: replanned.title, failure: replanned.failure };
      }
      return {
        kind: "failed",
        title: failureTitle,
        failure: { ok: false, code: 1001, message: transferMissingMessage(plan.op) },
      };
    }
    return { kind: "failed", title: failureTitle, failure: outcome };
  }
  if (plan.op === "move") {
    return { kind: "moved", plan, data: outcome.data as MoveItemsData };
  }
  return { kind: "copied", plan, data: outcome.data as CopyItemsData };
}

export interface TransferMigrateDeps {
  migrateNote(previous: NoteRef, next: NoteTarget): void;
  forgetFolders(paths: readonly string[]): void;
}

export interface TransferApplySummary {
  readonly selection: readonly SelectionItem[];
  readonly focus: SelectionItem | null;
  readonly revealPath: string;
  readonly hasFolderChange: boolean;
}

/**
 * 移动成功后的状态迁移：按返回的每篇旧/新路径迁移页签、草稿、自动保存与图片目标；
 * 新位置选择顶层已移动对象并定位到第一项，文件夹旧路径立即从树中移除。
 */
export function applyMoveSuccess(
  data: MoveItemsData,
  plan: TransferPlan,
  deps: TransferMigrateDeps,
): TransferApplySummary {
  for (const item of data.moved) {
    if (
      item.kind !== "note" ||
      item.note === undefined ||
      item.id === undefined ||
      item.id === ""
    ) {
      continue;
    }
    deps.migrateNote({ id: item.id, path: item.from }, targetOfNote(item.note));
  }
  const folderMoves = data.moved.filter(
    (item) => item.kind === "folder" && item.noop !== true && item.from !== item.to,
  );
  if (folderMoves.length > 0) {
    deps.forgetFolders(folderMoves.map((item) => item.from));
  }
  const movedNotes = new Map<string, MovedItem>();
  for (const item of data.moved) {
    if (item.kind === "note" && item.id !== undefined && item.id !== "") {
      movedNotes.set(noteKey({ id: item.id, path: item.from }), item);
    }
  }
  const folderTargets = new Map<string, string>();
  for (const item of folderMoves) {
    folderTargets.set(item.from, item.to);
  }
  const selection: SelectionItem[] = [];
  for (const item of plan.precheck.items) {
    if (item.noop === true) {
      continue;
    }
    if (item.kind === "folder") {
      selection.push(folderSelectionItem(folderTargets.get(item.path) ?? item.target));
      continue;
    }
    if (item.id === undefined || item.id === "") {
      continue;
    }
    const moved = movedNotes.get(noteKey({ id: item.id, path: item.path }));
    if (moved?.note !== undefined) {
      selection.push(noteSelectionItem({ id: moved.note.id, path: moved.note.path }));
    } else {
      selection.push(noteSelectionItem({ id: item.id, path: item.target }));
    }
  }
  const focus = selection[0] ?? null;
  return {
    selection,
    focus,
    revealPath: focus?.path ?? plan.dest,
    hasFolderChange: folderMoves.length > 0,
  };
}

/** 复制成功后的定位：不改源文件与源状态，按后端返回的新文件夹/新笔记选中顶层副本并定位。 */
export function applyCopySuccess(
  data: CopyItemsData,
  plan: TransferPlan,
): TransferApplySummary {
  const copiedFolders = data.folders ?? [];
  const selection: SelectionItem[] = [];
  for (const item of plan.precheck.items) {
    if (item.kind === "folder") {
      const copied =
        copiedFolders.find((folder) => folder.from === item.path && folder.to === item.target) ??
        copiedFolders.find((folder) => folder.from === item.path);
      selection.push(folderSelectionItem(copied?.to ?? item.target));
      continue;
    }
    const copiedNote = data.notes.find((note) => note.path === item.target);
    if (copiedNote !== undefined) {
      selection.push(noteSelectionItem({ id: copiedNote.id, path: copiedNote.path }));
    }
  }
  const focus = selection[0] ?? null;
  return {
    selection,
    focus,
    revealPath: focus?.path ?? plan.dest,
    hasFolderChange:
      copiedFolders.length > 0 || plan.precheck.items.some((item) => item.kind === "folder"),
  };
}
