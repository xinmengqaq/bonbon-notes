import assert from "node:assert/strict";
import { test } from "node:test";
import { createSearchStore, matches, orderRows } from "./store.ts";
import type { SearchRow } from "./store.ts";

const row = {
  searchTitle: "初雪",
  searchTags: "日记 家 冬天",
  searchBody: "今天早上窗外的雪落得很慢",
};

function searchRow(overrides: Partial<SearchRow> & { path?: string }): SearchRow & { path: string } {
  return {
    path: overrides.path ?? "row.md",
    searchTitle: "",
    searchTags: "",
    searchBody: "",
    mtime: Date.parse("2026-12-01T09:00:00Z"),
    ...overrides,
  };
}

test("空查询和只有空白的查询都算全中", () => {
  assert.equal(matches(row, ""), true);
  assert.equal(matches(row, "   "), true);
});

test("匹配标题、标签、正文，大小写不敏感", () => {
  assert.equal(matches(row, "初雪"), true);
  assert.equal(matches(row, "家"), true);
  assert.equal(matches(row, "窗外"), true);
  assert.equal(
    matches({ searchTitle: "", searchTags: "", searchBody: "css gradient" }, "CSS"),
    true,
  );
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

test("无搜索词时保持传入顺序，不重排最近更新列表", () => {
  const rows = [
    searchRow({ path: "older", mtime: Date.parse("2026-12-01T09:00:00Z") }),
    searchRow({ path: "newer", mtime: Date.parse("2026-12-10T09:00:00Z") }),
  ];
  assert.deepEqual(
    orderRows(rows, "").map((item) => item.path),
    ["older", "newer"],
  );
  assert.deepEqual(
    orderRows(rows, "   ").map((item) => item.path),
    ["older", "newer"],
  );
});

test("相关性：标题命中高于标签命中高于正文命中", () => {
  const rows = [
    searchRow({ path: "body", searchBody: "鲸", mtime: Date.parse("2026-12-09T09:00:00Z") }),
    searchRow({ path: "tag", searchTags: "鲸 日记", mtime: Date.parse("2026-12-08T09:00:00Z") }),
    searchRow({ path: "title", searchTitle: "鲸落", mtime: Date.parse("2026-12-01T09:00:00Z") }),
  ];
  assert.deepEqual(
    orderRows(rows, "鲸").map((item) => item.path),
    ["title", "tag", "body"],
  );
});

test("同字段内完全匹配优先于前缀匹配，再优先于普通包含", () => {
  const rows = [
    searchRow({ path: "contains", searchTitle: "去看雪山" }),
    searchRow({ path: "prefix", searchTitle: "雪山之巅" }),
    searchRow({ path: "exact", searchTitle: "雪山" }),
  ];
  assert.deepEqual(
    orderRows(rows, " 雪山 ").map((item) => item.path),
    ["exact", "prefix", "contains"],
  );
});

test("大小写不敏感，只对命中的行排序", () => {
  const rows = [
    searchRow({ path: "miss", searchTitle: "云", searchBody: "无关" }),
    searchRow({ path: "lower", searchTitle: "gradient", mtime: Date.parse("2026-12-02T09:00:00Z") }),
    searchRow({ path: "other", searchTitle: "css gradient", mtime: Date.parse("2026-12-03T09:00:00Z") }),
  ];
  assert.deepEqual(
    orderRows(rows, "GRADIENT").map((item) => item.path),
    ["lower", "other"],
  );
});

test("同分时按修改时间倒序，再按传入顺序稳定兜底", () => {
  const same = Date.parse("2026-12-05T09:00:00Z");
  const rows = [
    searchRow({ path: "a", searchBody: "星", mtime: same }),
    searchRow({ path: "b", searchBody: "星", mtime: Date.parse("2026-12-09T09:00:00Z") }),
    searchRow({ path: "c", searchBody: "星", mtime: same }),
    searchRow({ path: "bad", searchBody: "星", mtime: Number.NaN }),
  ];
  assert.deepEqual(
    orderRows(rows, "星").map((item) => item.path),
    ["b", "a", "c", "bad"],
  );
});
