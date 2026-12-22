import assert from "node:assert/strict";
import { test } from "node:test";
import {
  copyItemsMessageOf,
  directoryMessageOf,
  duplicateItemsMessageOf,
  folderDeleteMessageOf,
  folderCreateMessageOf,
  messageOf,
  moveItemsMessageOf,
  precheckItemsMessageOf,
  renameFolderInspectMessageOf,
  renameFolderMessageOf,
  transferPrecheckBlocked,
} from "./errors.ts";

test("固定文案", () => {
  assert.equal(messageOf(4003), "这个文件夹不能写入，换一个试试");
});

test("保存相关的文案", () => {
  assert.equal(messageOf(1001), "这篇笔记已经不在文件夹里了");
  assert.equal(messageOf(2004), "这篇笔记被别的程序改过，这次没有保存");
  assert.equal(messageOf(2006), "这篇笔记的数据有问题，看看文件内容");
});

test("带 detail 的文案", () => {
  assert.equal(messageOf(1003, "80"), "标题不能超过 80 个字符");
});

test("标签不合法的文案分超长和坏字符", () => {
  assert.equal(messageOf(1004, "24"), "标签不能超过 24 个字符");
  assert.equal(messageOf(1004, ""), "标签里有不能用的字符，改一下再试");
  assert.equal(messageOf(1004), "标签里有不能用的字符，改一下再试");
});

test("读取失败的文案说清是文件夹，不用兜底", () => {
  assert.equal(messageOf(2003), "读不到笔记文件夹，看看它还在不在原处");
});

test("名称冲突的文案提示重新起名，目录操作也沿用", () => {
  assert.equal(messageOf(1005), "这个名字已经存在，换一个试试");
  assert.equal(directoryMessageOf(1005), messageOf(1005));
});

test("文件夹含无法核验对象时整夹不处理，不用兜底也不出现码", () => {
  assert.equal(messageOf(1006), "文件夹里有无法核验的对象，整个文件夹没有删除");
  assert.equal(directoryMessageOf(1006), messageOf(1006));
  assert.doesNotMatch(directoryMessageOf(1006), /错误码|IO|异常|\d{4}/);
});

test("回收站失败说的是文件还在原处", () => {
  assert.equal(messageOf(5002), "没法移进系统回收站，文件还在原处");
});

test("图片错误的文案说清换一张什么", () => {
  assert.equal(messageOf(3001), "这个格式的图片用不了，换一张 JPG、PNG、WebP 或 GIF");
  assert.equal(messageOf(3003), "这张图片打不开，换一张试试");
});

test("回滚失败也用于删除，不限定是保存", () => {
  assert.equal(messageOf(2008), "这次操作没完成，也没法恢复到原来的状态，请检查磁盘后重启");
});

test("未知码和没有码都有兜底，不弹数字", () => {
  assert.equal(messageOf(9999), "出了点问题，请稍后再试");
  assert.equal(messageOf(undefined), "出了点问题，请稍后再试");
});

test("文案里不出现码和系统词", () => {
  const text = String(messageOf(2008)) + String(messageOf(2005));
  assert.doesNotMatch(text, /错误码|IO|异常|\d{4}/);
});

test("目录操作文案：2004/2007 用目录说法且不改保存文案，2008 带出未放回相对路径", () => {
  assert.equal(messageOf(2004), "这篇笔记被别的程序改过，这次没有保存");
  assert.match(directoryMessageOf(2004), /没有删除/);
  assert.notEqual(directoryMessageOf(2004), messageOf(2004));

  const rollback = directoryMessageOf(2007);
  assert.match(rollback, /放回|原处/);
  assert.match(rollback, /再试/);
  assert.notEqual(rollback, messageOf(undefined));

  const partial = directoryMessageOf(2008, "工作/一.md\n学习/二.md");
  assert.match(partial, /工作\/一\.md/);
  assert.match(partial, /学习\/二\.md/);
  assert.match(partial, /回收站/);
  assert.doesNotMatch(partial, /错误码|异常/);

  const noDetail = directoryMessageOf(2008);
  assert.match(noDetail, /没完成|没能/);
  assert.doesNotMatch(noDetail, /错误码|异常/);

  // 其余码回落到 messageOf，不受目录表影响。
  assert.equal(directoryMessageOf(5002), messageOf(5002));
  assert.equal(directoryMessageOf(undefined), messageOf(undefined));
  assert.equal(directoryMessageOf(9999), messageOf(9999));
});

test("文件夹检查/删除文案：1001/2004 用文件夹语义，1006 等其余沿用目录文案且不出现码词", () => {
  assert.notEqual(folderDeleteMessageOf(1001), messageOf(1001));
  assert.match(folderDeleteMessageOf(1001), /不在原来的位置/);
  assert.match(folderDeleteMessageOf(2004), /内容发生了变化/);
  assert.doesNotMatch(folderDeleteMessageOf(2004), /笔记|保存|没有删除/);
  assert.equal(folderDeleteMessageOf(1006), messageOf(1006));
  assert.equal(folderDeleteMessageOf(2007), directoryMessageOf(2007));
  assert.match(folderDeleteMessageOf(2008, "工作/一.md"), /工作\/一\.md/);
  assert.equal(folderDeleteMessageOf(5002), messageOf(5002));
  assert.equal(folderDeleteMessageOf(9999), messageOf(9999));
  assert.doesNotMatch(
    `${folderDeleteMessageOf(1001)}${folderDeleteMessageOf(2004)}${folderDeleteMessageOf(1006)}`,
    /错误码|IO|异常|\d{4}/,
  );
});

test("批量复制文案：2004/2007 不说删除，2008 有路径时带出，其余沿用原码文案", () => {
  assert.equal(duplicateItemsMessageOf(1001), "选中的笔记已经不在原来的位置了");
  const changed = duplicateItemsMessageOf(2004);
  assert.match(changed, /改过/);
  assert.match(changed, /再试/);
  assert.doesNotMatch(changed, /删除|保存/);

  const rolledBack = duplicateItemsMessageOf(2007);
  assert.match(rolledBack, /放回|原处/);
  assert.match(rolledBack, /再试/);
  assert.doesNotMatch(rolledBack, /删除/);

  assert.equal(duplicateItemsMessageOf(2008), messageOf(2008));
  const blocked = duplicateItemsMessageOf(2008, "工作/一.md\n学习/二.md");
  assert.match(blocked, /工作\/一\.md/);
  assert.match(blocked, /学习\/二\.md/);
  assert.doesNotMatch(blocked, /错误码|异常|\d{4}/);

  assert.equal(duplicateItemsMessageOf(1004, "24"), messageOf(1004, "24"));
  assert.equal(duplicateItemsMessageOf(1004, ""), messageOf(1004, ""));
  assert.equal(duplicateItemsMessageOf(5002), messageOf(5002));
  assert.equal(duplicateItemsMessageOf(9999), messageOf(9999));
  assert.equal(duplicateItemsMessageOf(undefined), messageOf(undefined));
});

test("移动、复制、重命名与预检文案：新 1007 有专属提示，冲突与引用阻止带出相对路径", () => {
  assert.equal(messageOf(1007), "笔记里的图片引用没法安全处理，这次操作没有执行");
  assert.equal(precheckItemsMessageOf(1006), "文件夹里有无法核验的对象，不能预检");
  assert.equal(
    precheckItemsMessageOf(1007, "工作/一.md"),
    "笔记里的图片引用无法安全处理，请先检查正文中的图片引用",
  );
  assert.equal(
    precheckItemsMessageOf(2004),
    "有的对象在预检后发生了变化，请重新预检",
  );
  assert.doesNotMatch(precheckItemsMessageOf(2004), /删除|保存/);

  assert.equal(
    moveItemsMessageOf(1005, "工作/一.md\n工作/二.md"),
    "目标位置有同名对象：工作/一.md、工作/二.md，这次没有移动",
  );
  assert.equal(moveItemsMessageOf(1005), "目标位置有同名对象，这次没有移动");
  assert.equal(
    moveItemsMessageOf(1007, "外部.md"),
    "这些笔记的图片引用无法安全重定位：外部.md，这次没有移动",
  );
  assert.match(moveItemsMessageOf(2007), /移动/);
  assert.match(moveItemsMessageOf(2007), /放回了原处/);
  assert.match(moveItemsMessageOf(2008, "工作/一.md"), /工作\/一\.md/);
  assert.match(moveItemsMessageOf(2008), /没能|没完成/);

  assert.equal(
    copyItemsMessageOf(1005, "归档/一.md"),
    "目标位置有同名对象：归档/一.md，这次没有复制",
  );
  assert.equal(copyItemsMessageOf(1006), "文件夹里有无法核验的对象，这次没有复制");
  assert.equal(
    copyItemsMessageOf(1007, "escape.md"),
    "这些笔记的图片引用无法安全重定位：escape.md，这次没有复制",
  );
  assert.match(copyItemsMessageOf(2007), /复制/);
  assert.match(copyItemsMessageOf(2007), /没有留下半成品/);
  assert.match(copyItemsMessageOf(2008, "归档/一.md"), /归档\/一\.md/);

  assert.equal(renameFolderMessageOf(1001), "选中的文件夹已经不在原来的位置了，请刷新后再试一次");
  assert.equal(renameFolderMessageOf(1002), "给文件夹起个名字");
  assert.equal(renameFolderMessageOf(1003, "80"), "文件夹名称不能超过 80 个字符");
  assert.equal(renameFolderMessageOf(1004), "文件夹名称里有不能用的字符，改一下再试");
  assert.equal(renameFolderMessageOf(1005), "这个名称已经存在，换一个试试");
  assert.equal(
    renameFolderMessageOf(1003),
    "文件夹名称太长了，缩短一点",
  );
  assert.equal(renameFolderMessageOf(1006), "文件夹里有无法核验的对象，这次没有重命名");
  assert.equal(
    renameFolderMessageOf(1007, "外部.md\n其他.md"),
    "这些笔记引用了这个文件夹里的资源：外部.md、其他.md，这次没有重命名",
  );
  assert.match(renameFolderMessageOf(2007), /重命名/);
  assert.match(renameFolderMessageOf(2008, "工作/项目/a.md"), /工作\/项目\/a\.md/);

  for (const [text, code] of [
    [moveItemsMessageOf(1005, "a.md"), "1005"],
    [moveItemsMessageOf(1007, "a.md"), "1007"],
    [copyItemsMessageOf(1005, "a.md"), "1005"],
    [copyItemsMessageOf(1007, "a.md"), "1007"],
    [renameFolderMessageOf(1007, "a.md"), "1007"],
  ] as const) {
    assert.match(text, /a\.md/);
    assert.doesNotMatch(text, new RegExp(`错误码|异常|${code}`));
  }
  for (const fn of [precheckItemsMessageOf, moveItemsMessageOf, copyItemsMessageOf, renameFolderMessageOf]) {
    assert.equal(fn(5002), messageOf(5002));
    assert.equal(fn(9999), messageOf(9999));
    assert.equal(fn(undefined), messageOf(undefined));
  }
});

test("新建文件夹的空名、超长与坏字符用文件夹说法，其余错误保留调用方文案", () => {
  assert.equal(folderCreateMessageOf(1002, "给这一页起个名字"), "给文件夹起个名字");
  assert.equal(folderCreateMessageOf(1003, "标题不能超过 80 个字符"), "文件夹名称不能超过 80 个字符");
  assert.equal(folderCreateMessageOf(1003, "标题太长了"), "文件夹名称太长了，缩短一点");
  assert.equal(folderCreateMessageOf(1004, "标签里有不能用的字符"), "文件夹名称里有不能用的字符，改一下再试");
  assert.equal(folderCreateMessageOf(1005, "这个名字已经存在，换一个试试"), "这个名字已经存在，换一个试试");
  assert.equal(folderCreateMessageOf(1001, "位置不在"), "目标文件夹已经不在原来的位置了，请换一个位置");
  assert.equal(folderCreateMessageOf(0, "桥出错"), "桥出错");
});

test("预检阻止信息：冲突、无法重定位引用与外部引用方都带出路径并明确没有执行", () => {
  assert.equal(transferPrecheckBlocked("move", {}), null);
  assert.equal(transferPrecheckBlocked("copy", { conflicts: [], unresolved: [], referencedBy: [] }), null);

  const conflict = transferPrecheckBlocked("move", { conflicts: ["归档/一.md", "归档/二.md"] });
  assert.deepEqual(conflict, {
    code: 1005,
    message: "目标位置有同名对象：归档/一.md、归档/二.md，这次没有移动",
  });
  const copyConflict = transferPrecheckBlocked("copy", { conflicts: ["归档/一.md"] });
  assert.equal(copyConflict?.code, 1005);
  assert.match(copyConflict?.message ?? "", /这次没有复制/);

  const unresolved = transferPrecheckBlocked("move", { unresolved: ["工作/一.md"] });
  assert.equal(unresolved?.code, 1007);
  assert.match(unresolved?.message ?? "", /图片引用无法安全重定位/);
  assert.match(unresolved?.message ?? "", /工作\/一\.md/);
  assert.match(unresolved?.message ?? "", /这次没有移动/);

  const external = transferPrecheckBlocked("move", { referencedBy: ["其他.md"] });
  assert.equal(external?.code, 1007);
  assert.match(external?.message ?? "", /其他笔记引用了要移动的文件夹里的资源/);
  assert.match(external?.message ?? "", /其他\.md/);
  assert.match(external?.message ?? "", /这次没有移动/);
  assert.doesNotMatch(external?.message ?? "", /错误码|异常|\d{4}/);

  const combined = transferPrecheckBlocked("move", {
    conflicts: ["a.md"],
    referencedBy: ["other.md"],
  });
  assert.equal(combined?.code, 1005);
  assert.match(combined?.message ?? "", /a\.md/);
  assert.match(combined?.message ?? "", /other\.md/);
  assert.match(combined?.message ?? "", /；/);
});

test("重命名前取指纹失败沿用重命名语义，其他错误保留原提示", () => {
  assert.equal(renameFolderInspectMessageOf(1006, "检查错误"), renameFolderMessageOf(1006));
  assert.equal(renameFolderInspectMessageOf(2004, "检查错误"), renameFolderMessageOf(2004));
  assert.equal(renameFolderInspectMessageOf(1001, "检查错误"), renameFolderMessageOf(1001));
  assert.equal(renameFolderInspectMessageOf(2003, "读不到"), "读不到");
  assert.equal(renameFolderInspectMessageOf(0, "桥出错"), "桥出错");
  assert.doesNotMatch(renameFolderInspectMessageOf(1006, ""), /删除|错误码|异常/);
});
