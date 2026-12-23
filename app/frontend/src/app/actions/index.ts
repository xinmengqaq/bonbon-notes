/*
 * 根层笔记动作编排：笔记动作表、目录菜单动作分发与删除确认后的清理流程。
 * 动作表原语在 shell；业务规则留在这里和所属模块，不塞进 shell/lib。
 * 只由组合根调用；React 状态（失败反馈、删除确认）通过注入回调接入，Node 可直接测。
 */
export { NOTE_ACTION_IDS, createNoteActions, duplicateNotes } from "./notes.ts";
export type {
  NoteActionContext,
  ReportFailure,
  NoteActionDeps,
  NoteActions,
  DuplicateNotesDeps,
} from "./notes.ts";
export { runLibraryMenuAction } from "./menu.ts";
export type { LibraryMenuDeps } from "./menu.ts";
export { removeNote, removeTargets, removeNotes } from "./delete.ts";
export type {
  RemoveNoteDeps,
  RemoveNotesDeps,
  DeleteFolderTarget,
  DeletionRequest,
  DeletionFailure,
  DeletionResult,
  RemoveTargetsDeps,
} from "./delete.ts";
export {
  deleteFailureTitle,
  inspectDeleteSelection,
  confirmDeleteSelection,
} from "./delete-confirm.ts";
export type {
  DeleteFolderInfo,
  DeleteSelectionPlan,
  InspectDeleteDeps,
  InspectDeleteResult,
  ConfirmDeleteDeps,
  ConfirmDeleteOutcome,
} from "./delete-confirm.ts";
export {
  precheckTransfer,
  submitTransfer,
  applyMoveSuccess,
  applyCopySuccess,
} from "./transfer.ts";
export type {
  TransferPlan,
  TransferPrecheckDeps,
  TransferPrecheckOutcome,
  TransferSubmitDeps,
  TransferSubmitOutcome,
  TransferMigrateDeps,
  TransferApplySummary,
} from "./transfer.ts";
export { renameFolderInline } from "./rename.ts";
export type { RenameFolderDeps, RenameFolderOutcome } from "./rename.ts";
export {
  GLOBAL_COMMAND_IDS,
  createGlobalCommands,
  buildPaletteCommands,
} from "./commands.ts";
export type {
  GlobalCommandContext,
  GlobalCommandDeps,
  GlobalCommands,
  PaletteCommandEntry,
  PaletteCommandSources,
} from "./commands.ts";
