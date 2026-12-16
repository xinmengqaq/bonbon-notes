import assert from "node:assert/strict";
import test from "node:test";
import { foldTags } from "./tag-fold.ts";

test("折叠默认只给开头五个，不会把全部标签都算进可见窗口", () => {
  const tags = Array.from({ length: 200 }, (_, index) => `标签${index + 1}`);
  const { start, shown } = foldTags(tags, 5, false);
  assert.equal(start, 0);
  assert.deepEqual(shown, ["标签1", "标签2", "标签3", "标签4", "标签5"]);
});

test("刚加过标签时给末尾五个，起始下标指向原数组", () => {
  const tags = Array.from({ length: 200 }, (_, index) => `标签${index + 1}`);
  const { start, shown } = foldTags(tags, 5, true);
  assert.equal(start, 195);
  assert.deepEqual(shown, ["标签196", "标签197", "标签198", "标签199", "标签200"]);
});

test("不超过五个时原样给出，末尾窗口从 0 开始", () => {
  assert.deepEqual(foldTags(["甲", "乙"], 5, true), { start: 0, shown: ["甲", "乙"] });
  assert.deepEqual(foldTags([], 5, true), { start: 0, shown: [] });
});
