import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { CreateFolderData } from "../../shared/types.ts";
import {
  createFolderPickerStore,
  pickerCreateDepth,
  pickerIndentOf,
  pickerRows,
  pickerTargetReason,
} from "./folderPicker.ts";
import { folderSelectionItem, noteSelectionItem } from "./selection.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const folderWork = folderSelectionItem("工作");
const folderMeeting = folderSelectionItem("工作/会议");
const note = noteSelectionItem({ id: "n1", path: "工作/会议/周一.md" });

test("目标禁用：自身与后代对移动和复制都不可选，目录段判断不把工作备份当后代", () => {
  const folders = ["工作备份", "工作", "工作/会议", "工作/会议/子层"];
  for (const op of ["move", "copy"] as const) {
    assert.equal(pickerTargetReason("工作", op, [folderWork]), "self");
    assert.equal(pickerTargetReason("工作/会议", op, [folderWork]), "inside");
    assert.equal(pickerTargetReason("工作/会议/子层", op, [folderWork]), "inside");
    assert.equal(pickerTargetReason("工作备份", op, [folderWork]), null);
  }
  // 选中的是子目录：它的父目录是移动原位置（只会 noop）不可选，自身仍为 self。
  assert.equal(pickerTargetReason("工作", "move", [folderMeeting]), "current");
  assert.equal(pickerTargetReason("工作/会议", "move", [folderMeeting]), "self");
  assert.ok(folders.length > 0);
});

test("目标禁用：移动原位置只在没有对象会真正移动时禁用；复制允许放入同目录", () => {
  // 单篇笔记的当前所在目录是移动原位置；复制到同一目录允许自动编号。
  assert.equal(pickerTargetReason("工作/会议", "move", [note]), "current");
  assert.equal(pickerTargetReason("工作", "move", [note]), null);
  assert.equal(pickerTargetReason("", "move", [noteSelectionItem({ id: "n2", path: "根.md" })]), "current");
  assert.equal(pickerTargetReason("工作/会议", "copy", [note]), null);

  // 文件夹自身对移动和复制都不可作为目标；移动到父目录（原位置）禁用，复制到父目录允许。
  assert.equal(pickerTargetReason("工作", "move", [folderWork]), "self");
  assert.equal(pickerTargetReason("工作", "copy", [folderWork]), "self");
  assert.equal(pickerTargetReason("", "move", [folderWork]), "current");
  assert.equal(pickerTargetReason("", "copy", [folderWork]), null);

  // 跨目录多选：某个对象的原目录仍可能让另一个对象移动，不误禁有效目标。
  const other = noteSelectionItem({ id: "n1", path: "学习/Go.md" });
  assert.equal(pickerTargetReason("工作/会议", "move", [note, other]), null);
  assert.equal(pickerTargetReason("学习", "move", [note, other]), null);
  // 所有对象都在同一个原目录时才禁用。
  const sameA = noteSelectionItem({ id: "n1", path: "工作/会议/a.md" });
  const sameB = noteSelectionItem({ id: "n2", path: "工作/会议/b.md" });
  assert.equal(pickerTargetReason("工作/会议", "move", [sameA, sameB]), "current");
});

test("文件夹树只列文件夹与根目录：自然排序、嵌套层级、折叠隐藏子目录、空文件夹保留", () => {
  const folders = ["工作/会议", "工作/空", "工作备份", "学习", "学习/第10章", "学习/第2章"];
  const rows = pickerRows(folders, new Set(), "move", []);
  assert.deepEqual(
    rows.map((row) => [row.path, row.depth, row.hasChildren]),
    [
      ["", 0, true],
      ["工作", 1, true],
      ["工作/会议", 2, false],
      ["工作/空", 2, false],
      ["工作备份", 1, false],
      ["学习", 1, true],
      ["学习/第2章", 2, false],
      ["学习/第10章", 2, false],
    ],
  );
  assert.equal(rows.every((row) => row.disabled === false), true);

  const collapsed = pickerRows(folders, new Set(["工作"]), "move", []);
  assert.deepEqual(
    collapsed.filter((row) => row.depth > 1).map((row) => row.path),
    ["学习/第2章", "学习/第10章"],
  );
  // 折叠根目录隐藏全部文件夹。
  const rootCollapsed = pickerRows(folders, new Set([""]), "move", []);
  assert.deepEqual(rootCollapsed.map((row) => row.path), [""]);
});

test("文件夹树行带禁用状态与缩进上限", () => {
  const rows = pickerRows(["工作", "工作/会议", "学习"], new Set(), "move", [folderWork]);
  const byPath = new Map(rows.map((row) => [row.path, row]));
  assert.equal(byPath.get("工作")?.disabled, true);
  assert.equal(byPath.get("工作")?.reason, "self");
  assert.equal(byPath.get("工作/会议")?.disabled, true);
  assert.equal(byPath.get("工作/会议")?.reason, "inside");
  assert.equal(byPath.get("")?.disabled, true);
  assert.equal(byPath.get("")?.reason, "current");
  assert.equal(byPath.get("学习")?.disabled, false);
  assert.equal(pickerIndentOf(0), 0);
  assert.equal(pickerIndentOf(2), 2);
  assert.equal(pickerIndentOf(9), 4);
});

test("新建行插在父目录之后，缩进取父目录深度加一", () => {
  const rows = pickerRows(["工作", "工作/会议", "学习"], new Set(), "move", [note]);
  assert.equal(pickerCreateDepth(rows, ""), 1);
  assert.equal(pickerCreateDepth(rows, "工作"), 2);
  assert.equal(pickerCreateDepth(rows, "工作/会议"), 3);
  assert.equal(pickerCreateDepth(rows, "不存在"), 0);
});

test("窗口状态：打开清空目标，非法目标与后代不可选，取消/关闭不改变目录", () => {
  const store = createFolderPickerStore(async () => ({ ok: true, data: { path: "x" } }));
  store.open("move", [folderWork], ["工作", "工作/会议", "学习"]);
  assert.equal(store.get().open, true);
  assert.equal(store.get().selected, null);
  assert.equal(store.get().creating, null);
  store.select("工作");
  assert.equal(store.get().selected, null);
  store.select("工作/会议");
  assert.equal(store.get().selected, null);
  store.select("学习");
  assert.equal(store.get().selected, "学习");
  // 所选文件夹的父目录（根）是移动原位置，禁用且不改变已选目标。
  store.select("");
  assert.equal(store.get().selected, "学习");

  store.toggle("工作");
  assert.equal(store.get().collapsed.has("工作"), true);
  store.close();
  assert.equal(store.get().open, false);
  assert.equal(store.get().selected, null);
  assert.equal(store.get().items.length, 0);
});

test("复制允许选择同目录作为目标；复制文件夹可选其父目录，移动不可选原位置", () => {
  const store = createFolderPickerStore(async () => ({ ok: true, data: { path: "x" } }));
  store.open("copy", [folderWork], ["工作", "学习"]);
  store.select("工作");
  assert.equal(store.get().selected, null);
  store.select("");
  assert.equal(store.get().selected, "");

  const noteStore = createFolderPickerStore(async () => ({ ok: true, data: { path: "x" } }));
  noteStore.open("copy", [note], ["工作", "工作/会议"]);
  noteStore.select("工作/会议");
  assert.equal(noteStore.get().selected, "工作/会议");
  noteStore.select("");
  assert.equal(noteStore.get().selected, "");
});

test("就地新建文件夹：默认建在已选目标内，成功后加入列表、展开祖先并选中新目录", async () => {
  const calls: { parent: string; name: string }[] = [];
  const store = createFolderPickerStore(async (parent, name) => {
    calls.push({ parent, name });
    return { ok: true, data: { path: parent === "" ? name : `${parent}/${name}` } };
  });
  store.open("copy", [note], ["工作", "工作/会议", "学习"]);
  store.toggle("工作/会议");
  store.select("工作/会议");
  store.startCreate();
  assert.deepEqual(store.get().creating, {
    parent: "工作/会议",
    name: "",
    pending: false,
    error: null,
    errorField: null,
  });
  assert.equal(store.get().collapsed.has("工作/会议"), false);
  store.setCreateName("新项目");
  assert.equal(await store.submitCreate(), "工作/会议/新项目");
  assert.deepEqual(calls, [{ parent: "工作/会议", name: "新项目" }]);
  const state = store.get();
  assert.equal(state.creating, null);
  assert.equal(state.selected, "工作/会议/新项目");
  assert.equal(state.folders.includes("工作/会议/新项目"), true);
  assert.equal(state.collapsed.has("工作/会议"), false);

  // 未选目标时在根目录新建，并展开根目录。
  store.select("工作");
  const rootStore = createFolderPickerStore(async (parent, name) => ({
    ok: true,
    data: { path: parent === "" ? name : `${parent}/${name}` },
  }));
  rootStore.open("copy", [folderWork], ["工作"]);
  rootStore.toggle("");
  rootStore.startCreate();
  assert.equal(rootStore.get().creating?.parent, "");
  assert.equal(rootStore.get().collapsed.has(""), false);
  rootStore.setCreateName("新目录");
  assert.equal(await rootStore.submitCreate(), "新目录");
  assert.equal(rootStore.get().selected, "新目录");
});

test("就地新建失败保留输入并按名称字段标记 1002/1003/1004/1005，其余错误也给出行内文案", async () => {
  for (const [code, field, message] of [
    [1005, "name", "错误-1005"],
    [1002, "name", "给文件夹起个名字"],
    [1003, "name", "文件夹名称太长了，缩短一点"],
    [1004, "name", "文件夹名称里有不能用的字符，改一下再试"],
    [1001, "location", "目标文件夹已经不在原来的位置了，请换一个位置"],
    [2005, null, "错误-2005"],
  ] as const) {
    const store = createFolderPickerStore(async () => ({
      ok: false,
      code,
      message: `错误-${code}`,
    }));
    store.open("move", [note], ["工作"]);
    store.startCreate();
    store.setCreateName("会议记录");
    assert.equal(await store.submitCreate(), null);
    const state = store.get();
    assert.equal(state.open, true);
    assert.equal(state.creating?.name, "会议记录");
    assert.equal(state.creating?.pending, false);
    assert.equal(state.creating?.error, message);
    assert.equal(state.creating?.errorField, field);
    store.setCreateName("会议记录二");
    assert.equal(store.get().creating?.error, null);
    assert.equal(store.get().creating?.errorField, null);
  }
});

test("新建输入保留输入名称：点击另一个可选目标即把新建位置移过去，清掉旧错误", async () => {
  const store = createFolderPickerStore(async () => ({
    ok: false,
    code: 1005,
    message: "重名",
  }));
  store.open("copy", [note], ["工作", "工作/会议", "学习"]);
  store.select("工作/会议");
  store.startCreate();
  store.setCreateName("新项目");
  assert.equal(await store.submitCreate(), null);
  assert.notEqual(store.get().creating?.error, null);

  store.select("学习");
  const state = store.get();
  assert.equal(state.selected, "学习");
  assert.equal(state.creating?.parent, "学习");
  assert.equal(state.creating?.name, "新项目");
  assert.equal(state.creating?.error, null);
  assert.equal(state.creating?.errorField, null);
});

test("新建请求在途防重复提交、防关闭；畸形响应与抛错不伪造成功", async () => {
  const gate = deferred<Outcome<CreateFolderData>>();
  let calls = 0;
  const store = createFolderPickerStore(() => {
    calls += 1;
    return gate.promise;
  });
  store.open("move", [note], ["工作"]);
  store.startCreate();
  store.setCreateName("新目录");
  const first = store.submitCreate();
  assert.equal(store.get().creating?.pending, true);
  assert.equal(await store.submitCreate(), null);
  store.cancelCreate();
  store.close();
  assert.equal(store.get().open, true);
  assert.equal(calls, 1);
  gate.resolve({ ok: true, data: { path: "新目录" } });
  assert.equal(await first, "新目录");
  assert.equal(store.get().selected, "新目录");

  const malformed = createFolderPickerStore(async () => ({ ok: true, data: { path: "" } }));
  malformed.open("move", [note], []);
  malformed.startCreate();
  malformed.setCreateName("新目录");
  assert.equal(await malformed.submitCreate(), null);
  assert.equal(malformed.get().creating?.pending, false);
  assert.equal(malformed.get().creating?.name, "新目录");

  const thrown = createFolderPickerStore(async () => {
    throw new Error("bridge gone");
  });
  thrown.open("move", [note], []);
  thrown.startCreate();
  thrown.setCreateName("新目录");
  assert.equal(await thrown.submitCreate(), null);
  assert.equal(thrown.get().creating?.error, "出了点问题，请稍后再试");

  // 取消新建只收起输入，不改目标选择。
  thrown.cancelCreate();
  assert.equal(thrown.get().creating, null);
  assert.equal(thrown.get().selected, null);
});
