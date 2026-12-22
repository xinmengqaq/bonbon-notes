import assert from "node:assert/strict";
import { test } from "node:test";
import { isUsableOutsideDeleteFocus, planDeleteFocus, restoreDeleteFocus } from "./app-focus.ts";
import type { DeleteFocusDom, FocusCandidate, LibraryFocusRow } from "./app-focus.ts";

const folderWork: LibraryFocusRow = { kind: "folder", path: "工作" };
const noteA: LibraryFocusRow = { kind: "note", id: "n1", path: "a.md" };
const noteB: LibraryFocusRow = { kind: "note", id: "n2", path: "b.md" };
const noteC: LibraryFocusRow = { kind: "note", id: "n3", path: "c.md" };
const VISIBLE: LibraryFocusRow[] = [folderWork, noteA, noteB, noteC];

test("单篇删除：优先回到目标笔记行，相邻行先向后、再向前", () => {
  const plan = planDeleteFocus({
    singleTarget: { id: "n2", path: "b.md" },
    visible: VISIBLE,
    selection: { selected: [noteA], focus: noteA },
  });

  assert.deepEqual(plan.preferred, [noteB]);
  assert.deepEqual(plan.adjacent, [noteC, noteA, folderWork]);
});

test("单篇目标已不在可见行时仍作为首选，相邻候选覆盖当前可见行", () => {
  const plan = planDeleteFocus({
    singleTarget: { id: "gone", path: "gone.md" },
    visible: VISIBLE,
  });

  assert.deepEqual(plan.preferred, [{ kind: "note", id: "gone", path: "gone.md" }]);
  assert.deepEqual(plan.adjacent, VISIBLE);
});

test("单个文件夹删除确认关闭后：优先回文件夹行，已不存在时按相邻可见行顺序回落", () => {
  const plan = planDeleteFocus({
    singleTarget: null,
    visible: VISIBLE,
    selection: { selected: [folderWork], focus: folderWork },
  });
  assert.deepEqual(plan.preferred, [folderWork]);
  assert.deepEqual(plan.adjacent, [noteA, noteB, noteC]);
});

test("多选：选区焦点行优先，其后是选中行；相邻行围绕焦点行展开并去重", () => {
  const plan = planDeleteFocus({
    singleTarget: null,
    visible: VISIBLE,
    selection: { selected: [noteA, noteB, noteC], focus: noteB },
  });

  assert.deepEqual(plan.preferred, [noteB, noteA, noteC]);
  assert.deepEqual(plan.adjacent, [folderWork]);

  const focusedFolder = planDeleteFocus({
    singleTarget: null,
    visible: VISIBLE,
    selection: { selected: [noteA, noteC], focus: folderWork },
  });
  assert.deepEqual(focusedFolder.preferred, [folderWork, noteA, noteC]);
  assert.deepEqual(focusedFolder.adjacent, [noteB]);
});

test("多选选区为空时退回批量目标行；同一 id 不同路径不合并", () => {
  const copyA: LibraryFocusRow = { kind: "note", id: "same", path: "x.md" };
  const copyB: LibraryFocusRow = { kind: "note", id: "same", path: "y.md" };
  const plan = planDeleteFocus({
    singleTarget: null,
    visible: [copyA, copyB],
    selection: null,
    targets: [
      { id: "same", path: "x.md" },
      { id: "same", path: "y.md" },
    ],
  });

  assert.deepEqual(plan.preferred, [copyA, copyB]);
  assert.deepEqual(plan.adjacent, []);

  const empty = planDeleteFocus({ visible: [], selection: null });
  assert.deepEqual(empty, { preferred: [], adjacent: [] });
});

interface FakeElement {
  isConnected: boolean;
  hidden: boolean;
  inert: boolean;
  focused: number;
  scrolled: number;
  focus(options?: { preventScroll?: boolean }): void;
  scrollIntoView(options?: { block?: "nearest" }): void;
  closest(selector: string): FakeElement | null;
}

function rowKey(row: LibraryFocusRow): string {
  return row.kind === "note" ? `note:${row.id}:${row.path}` : `folder:${row.path}`;
}

function fakeHarness() {
  const active: { current: FakeElement | null } = { current: null };
  const element = (options: { connected?: boolean; hidden?: boolean; inert?: boolean; focusable?: boolean } = {}) => {
    const el: FakeElement = {
      isConnected: options.connected ?? true,
      hidden: options.hidden ?? false,
      inert: options.inert ?? false,
      focused: 0,
      scrolled: 0,
      focus() {
        if (options.focusable === false) {
          return;
        }
        active.current = el;
        el.focused += 1;
      },
      scrollIntoView() {
        el.scrolled += 1;
      },
      closest(selector: string) {
        if (selector === "[hidden]" && el.hidden) {
          return el;
        }
        if (selector === "[inert]" && el.inert) {
          return el;
        }
        return null;
      },
    };
    return el;
  };
  const dom: DeleteFocusDom = {
    findRow: () => null,
    firstVisibleRow: () => null,
    libraryBody: () => null,
    activeElement: () => active.current as unknown as Element | null,
  };
  return { active, element, dom };
}

test("归位优先选择仍存在的首选行并滚动到可见区域", () => {
  const h = fakeHarness();
  const target = h.element();
  const neighbor = h.element();
  const rows = new Map<string, FakeElement>([[rowKey(noteB), target], [rowKey(noteC), neighbor]]);
  const dom: DeleteFocusDom = {
    ...h.dom,
    findRow: (row) => (rows.get(rowKey(row)) as unknown as HTMLElement | undefined) ?? null,
  };
  const plan = planDeleteFocus({ singleTarget: { id: "n2", path: "b.md" }, visible: VISIBLE });

  assert.equal(restoreDeleteFocus(plan, dom), true);
  assert.equal(h.active.current, target);
  assert.equal(target.focused, 1);
  assert.equal(target.scrolled, 1);
  assert.equal(neighbor.focused, 0);
});

test("首选行已卸载/隐藏/不可聚焦或失焦时跳过，改用相邻行，最后回退目录容器", () => {
  const h = fakeHarness();
  const hidden = h.element({ hidden: true });
  const neighbor = h.element();
  const hiddenPlan = planDeleteFocus({ singleTarget: { id: "n2", path: "b.md" }, visible: VISIBLE });
  const hiddenRows = new Map<string, FakeElement>([
    [rowKey(noteB), hidden],
    [rowKey(noteC), neighbor],
  ]);
  const hiddenDom: DeleteFocusDom = {
    ...h.dom,
    findRow: (row) => (hiddenRows.get(rowKey(row)) as unknown as HTMLElement | undefined) ?? null,
  };
  assert.equal(restoreDeleteFocus(hiddenPlan, hiddenDom), true);
  assert.equal(h.active.current, neighbor);
  assert.equal(hidden.focused, 0);

  h.active.current = null;
  const gone = h.element({ connected: false });
  const inert = h.element({ inert: true });
  const unfocusable = h.element({ focusable: false });
  const allBadRows = new Map<string, FakeElement>([
    [rowKey(noteB), gone],
    [rowKey(noteC), inert],
    [rowKey(noteA), unfocusable],
    [rowKey(folderWork), unfocusable],
  ]);
  const first = h.element();
  const body = h.element();
  const fallbackDom: DeleteFocusDom = {
    ...h.dom,
    findRow: (row) => (allBadRows.get(rowKey(row)) as unknown as HTMLElement | undefined) ?? null,
    firstVisibleRow: () => first as unknown as HTMLElement,
    libraryBody: () => body as unknown as HTMLElement,
  };
  assert.equal(restoreDeleteFocus(hiddenPlan, fallbackDom), true);
  assert.equal(h.active.current, first);
  assert.equal(gone.focused + inert.focused + unfocusable.focused, 0);
  assert.equal(body.focused, 0);

  h.active.current = null;
  const hiddenBody = h.element({ hidden: true });
  const bodyOnly: DeleteFocusDom = {
    ...h.dom,
    findRow: () => null,
    firstVisibleRow: () => null,
    libraryBody: () => hiddenBody as unknown as HTMLElement,
  };
  assert.equal(restoreDeleteFocus(hiddenPlan, bodyOnly), false);
  assert.equal(h.active.current, null);
  assert.equal(hiddenBody.focused, 0);
});
function focusCandidate(options: {
  connected?: boolean;
  blockedBy?: string | null;
  disabled?: boolean;
  ariaDisabled?: boolean;
} = {}): FocusCandidate {
  const blockedBy = options.blockedBy ?? null;
  return {
    isConnected: options.connected ?? true,
    closest: (selector) => (blockedBy !== null && selector.includes(blockedBy) ? {} : null),
    matches: (selector) =>
      (options.disabled === true && selector.includes(":disabled")) ||
      (options.ariaDisabled === true && selector.includes("aria-disabled")),
  };
}

test("回焦前识别用户是否真的把焦点移到可用的外部控件", () => {
  const body = { name: "body" };
  const documentElement = { name: "html" };

  assert.equal(isUsableOutsideDeleteFocus(null, body, documentElement), false);
  assert.equal(isUsableOutsideDeleteFocus(body as unknown as FocusCandidate, body, documentElement), false);
  assert.equal(
    isUsableOutsideDeleteFocus(documentElement as unknown as FocusCandidate, body, documentElement),
    false,
  );
  assert.equal(
    isUsableOutsideDeleteFocus(focusCandidate({ connected: false }), body, documentElement),
    false,
  );
  for (const blockedBy of [
    '[role="dialog"]',
    '[role="alertdialog"]',
    ".confirm",
    "[inert]",
    "[hidden]",
    "[data-radix-focus-guard]",
  ]) {
    assert.equal(
      isUsableOutsideDeleteFocus(focusCandidate({ blockedBy }), body, documentElement),
      false,
      blockedBy,
    );
  }
  assert.equal(
    isUsableOutsideDeleteFocus(focusCandidate({ disabled: true }), body, documentElement),
    false,
  );
  assert.equal(
    isUsableOutsideDeleteFocus(focusCandidate({ ariaDisabled: true }), body, documentElement),
    false,
  );
  assert.equal(
    isUsableOutsideDeleteFocus(focusCandidate(), body, documentElement),
    true,
  );
});
