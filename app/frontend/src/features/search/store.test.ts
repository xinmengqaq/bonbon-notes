import assert from "node:assert/strict";
import { test } from "node:test";
import { createSearchStore, matches } from "./store.ts";

const row = { searchText: "初雪 日记 家 今天早上窗外的雪落得很慢" };

test("空查询和只有空白的查询都算全中", () => {
  assert.equal(matches(row, ""), true);
  assert.equal(matches(row, "   "), true);
});

test("匹配标题、标签、正文，大小写不敏感", () => {
  assert.equal(matches(row, "初雪"), true);
  assert.equal(matches(row, "家"), true);
  assert.equal(matches(row, "窗外"), true);
  assert.equal(matches({ searchText: "css gradient" }, "CSS"), true);
  assert.equal(matches(row, "没有的词"), false);
});

test("store 只在值变化时通知订阅者", () => {
  const store = createSearchStore();
  const seen: string[] = [];
  const off = store.subscribe(() => {
    seen.push(store.get());
  });

  store.set("初雪");
  store.set("初雪");
  store.set("");

  assert.deepEqual(seen, ["初雪", ""]);
  assert.equal(store.get(), "");

  off();
  store.set("不会通知");
  assert.deepEqual(seen, ["初雪", ""]);
});
