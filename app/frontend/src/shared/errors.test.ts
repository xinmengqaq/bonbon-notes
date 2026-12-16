import assert from "node:assert/strict";
import { test } from "node:test";
import { messageOf } from "./errors.ts";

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
