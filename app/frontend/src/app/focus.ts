/*
 * 根层焦点归属：只由 App.tsx 调用。
 * 新建成功后交给编辑器；普通关闭编辑弹窗时回到触发元素或其所在笔记行/合理邻居；
 * 删除确认框关闭后退回目录行或目录容器。
 */
import type { NoteRef } from "../shared/types.ts";

export interface DialogFocusTarget {
  mode: "create" | "edit";
  noteId: string;
  notePath: string;
  trigger: HTMLElement | null;
}

export function restoreDialogFocus(closed: DialogFocusTarget): void {
  const trigger = closed.trigger;
  if (trigger !== null && trigger.isConnected && trigger.closest("[inert]") === null) {
    trigger.focus({ preventScroll: true });
    return;
  }
  if (closed.mode === "edit" && closed.noteId !== "") {
    const row =
      closed.notePath !== ""
        ? document.querySelector<HTMLElement>(
            `.note-row[data-note-key="${CSS.escape(closed.notePath)}"] .note`,
          )
        : null;
    if (row !== null) {
      row.focus({ preventScroll: true });
      return;
    }
  }
  const create = document.querySelector<HTMLElement>(
    ".library__new:not(:disabled), .tabs__add:not(:disabled), .pane-empty button",
  );
  if (create !== null) {
    create.focus({ preventScroll: true });
    return;
  }
  document.querySelector<HTMLElement>(".library__body")?.focus({ preventScroll: true });
}

export type LibraryFocusRow =
  | { kind: "note"; id: string; path: string }
  | { kind: "folder"; path: string };

/** 打开删除确认框时捕获的焦点归位计划；关闭后只按这份快照找仍存在的行。 */
export interface DeleteFocusPlan {
  /** 优先恢复的行：单篇是目标笔记行；多选是选区焦点行与选中行。 */
  readonly preferred: readonly LibraryFocusRow[];
  /** 首选行都不在时按由近到远尝试的相邻可见行。 */
  readonly adjacent: readonly LibraryFocusRow[];
}

export interface DeleteFocusPlanInput {
  /** 单篇删除的目标笔记；批量删除传 null。 */
  singleTarget?: NoteRef | null;
  /** 当前可见行快照：树模式含文件夹行，筛选模式只有结果笔记。 */
  visible: readonly LibraryFocusRow[];
  /** 多选取消/失败时优先回选区焦点；没有选区传 null。 */
  selection?: {
    readonly selected: readonly LibraryFocusRow[];
    readonly focus: LibraryFocusRow | null;
  } | null;
  /** 批量删除的目标笔记；选区焦点缺失时用来定位相邻行。 */
  targets?: readonly NoteRef[];
}

function focusRowKey(row: LibraryFocusRow): string {
  return row.kind === "note" ? `note|${row.path}|${row.id}` : `folder|${row.path}`;
}

function noteFocusRow(ref: NoteRef): LibraryFocusRow {
  return { kind: "note", id: ref.id, path: ref.path };
}

function uniqueFocusRows(rows: readonly LibraryFocusRow[]): LibraryFocusRow[] {
  const seen = new Set<string>();
  const result: LibraryFocusRow[] = [];
  for (const row of rows) {
    const key = focusRowKey(row);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(row);
  }
  return result;
}

/**
 * 为删除确认框生成焦点归位顺序：
 * - 单篇：先回到该笔记行；多选：先回到选区焦点行，再依次是选中行。
 * - 目标/焦点行已不在时，按可见行顺序从它后面向前、再从前面向后找第一个仍存在的行。
 */
export function planDeleteFocus(input: DeleteFocusPlanInput): DeleteFocusPlan {
  const preferred: LibraryFocusRow[] = [];
  const single = input.singleTarget ?? null;
  if (single !== null && single.path !== "") {
    preferred.push(noteFocusRow(single));
  } else {
    const selection = input.selection ?? null;
    if (selection?.focus != null) {
      preferred.push(selection.focus);
    }
    for (const item of selection?.selected ?? []) {
      preferred.push(item);
    }
    if (preferred.length === 0 && input.targets !== undefined) {
      for (const target of input.targets) {
        if (target.path !== "") {
          preferred.push(noteFocusRow(target));
        }
      }
    }
  }
  const orderedPreferred = uniqueFocusRows(preferred);
  const visible = input.visible;
  const preferredKeys = new Set(orderedPreferred.map(focusRowKey));
  let anchor = visible.findIndex((row) => preferredKeys.has(focusRowKey(row)));
  if (anchor < 0 && input.targets !== undefined) {
    const targetKeys = new Set(
      input.targets.map((target) => focusRowKey(noteFocusRow(target))),
    );
    anchor = visible.findIndex((row) => targetKeys.has(focusRowKey(row)));
  }
  if (anchor < 0) {
    return { preferred: orderedPreferred, adjacent: uniqueFocusRows(visible) };
  }
  const adjacent: LibraryFocusRow[] = [];
  for (let index = anchor + 1; index < visible.length; index += 1) {
    const row = visible[index]!;
    if (!preferredKeys.has(focusRowKey(row))) {
      adjacent.push(row);
    }
  }
  for (let index = anchor - 1; index >= 0; index -= 1) {
    const row = visible[index]!;
    if (!preferredKeys.has(focusRowKey(row))) {
      adjacent.push(row);
    }
  }
  return { preferred: orderedPreferred, adjacent: uniqueFocusRows(adjacent) };
}

/** 焦点归位用到的 DOM 查询；测试可注入假实现，生产用默认浏览器查询。 */
export interface DeleteFocusDom {
  findRow(row: LibraryFocusRow): HTMLElement | null;
  firstVisibleRow(): HTMLElement | null;
  libraryBody(): HTMLElement | null;
  activeElement(): Element | null;
}

function focusRowElement(row: LibraryFocusRow): HTMLElement | null {
  const path = CSS.escape(row.path);
  if (row.kind === "folder") {
    return document.querySelector<HTMLElement>(
      `.folder-row[data-folder-path="${path}"] .folder-row__button`,
    );
  }
  return document.querySelector<HTMLElement>(`.note-row[data-note-key="${path}"] .note`);
}

const BROWSER_FOCUS_DOM: DeleteFocusDom = {
  findRow: focusRowElement,
  firstVisibleRow: () =>
    document.querySelector<HTMLElement>(
      ".library__rows .note-row .note, .library__rows .folder-row .folder-row__button",
    ),
  libraryBody: () => document.querySelector<HTMLElement>(".library__body"),
  activeElement: () => document.activeElement,
};

function focusDomElement(element: HTMLElement | null, dom: DeleteFocusDom): boolean {
  if (
    element === null ||
    !element.isConnected ||
    element.closest("[inert]") !== null ||
    element.closest("[hidden]") !== null
  ) {
    return false;
  }
  element.focus({ preventScroll: true });
  if (dom.activeElement() !== element) {
    return false;
  }
  element.scrollIntoView({ block: "nearest" });
  return true;
}

/**
 * 删除确认框关闭后退回目录：首选行 → 相邻可见行 → 目录里第一条可见行 → 目录容器。
 * 都不可用时不动焦点（例如目录面板被切走），不把焦点丢给无处可去的元素。
 */
export function restoreDeleteFocus(
  plan: DeleteFocusPlan,
  dom: DeleteFocusDom = BROWSER_FOCUS_DOM,
): boolean {
  for (const row of plan.preferred) {
    if (focusDomElement(dom.findRow(row), dom)) {
      return true;
    }
  }
  for (const row of plan.adjacent) {
    if (focusDomElement(dom.findRow(row), dom)) {
      return true;
    }
  }
  if (focusDomElement(dom.firstVisibleRow(), dom)) {
    return true;
  }
  return focusDomElement(dom.libraryBody(), dom);
}

/** 直接聚焦目录里的某一行；移动/复制/重命名结束后定位新位置用。 */
export function focusLibraryRow(row: LibraryFocusRow): boolean {
  return focusDomElement(BROWSER_FOCUS_DOM.findRow(row), BROWSER_FOCUS_DOM);
}

/** 可参与“用户是否已把焦点移到外部控件”判断的元素形状；Node 测试可注入假对象。 */
export interface FocusCandidate {
  readonly isConnected: boolean;
  closest(selector: string): unknown | null;
  matches(selector: string): boolean;
}

/**
 * 删除流程结束准备回焦前，判断当前焦点是否已被用户移到可用的外部控件。
 * 对话框内部元素、已断开或 inert/hidden 的元素、禁用控件都不算用户焦点，
 * 这时仍需把焦点还给目录；编辑器、输入框、其他行等可用外部控件才跳过。
 */
export function isUsableOutsideDeleteFocus(
  active: FocusCandidate | null,
  body: unknown,
  documentElement: unknown,
): boolean {
  if (active === null || active === body || active === documentElement) {
    return false;
  }
  if (!active.isConnected) {
    return false;
  }
  if (
    active.closest(
      '[role="dialog"], [role="alertdialog"], .confirm, [inert], [hidden], [data-radix-focus-guard]',
    ) !== null
  ) {
    return false;
  }
  if (active.matches(":disabled, [aria-disabled='true']")) {
    return false;
  }
  return true;
}
