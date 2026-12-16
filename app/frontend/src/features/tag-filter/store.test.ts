import assert from "node:assert/strict";
import { test } from "node:test";
import { collectTags, createTagFilterStore, matchesTag, orderTagCandidates, rowTags } from "./store.ts";

test("标签按篇去重、按篇数排序，同数按第一次出现", () => {
  const tags = collectTags([
    { tags: ["日记", "家", "日记"] },
    { tags: ["读书", "日记", "  "] },
    { tags: ["家", "日记", ""] },
    { tags: ["读书"] },
  ]);

  assert.deepEqual(tags, ["日记", "家", "读书"]);
});

test("同一篇里重复的标签只算一次", () => {
  // 按出现次数算会先算出 a=2，把 a 排到 b 前面；按篇算 b=2、a=1。
  assert.deepEqual(collectTags([{ tags: ["a", "a"] }, { tags: ["b"] }, { tags: ["b"] }]), ["b", "a"]);
  // 两边各一篇时并列，a 先出现。
  assert.deepEqual(collectTags([{ tags: ["a"] }, { tags: ["b", "b"] }]), ["a", "b"]);
});

test("空标签和只有空白的标签不出现，首尾空白不影响计数", () => {
  assert.deepEqual(collectTags([{ tags: ["", " ", "日记"] }]), ["日记"]);
  assert.deepEqual(collectTags([{ tags: [" 日记 "] }, { tags: ["日记"] }, { tags: ["家"] }]), ["日记", "家"]);
});

test("没有笔记时没有标签", () => {
  assert.deepEqual(collectTags([]), []);
  assert.deepEqual(collectTags([{ tags: [] }]), []);
});

test("全部放行；选中标签只留带它的笔记", () => {
  const row = { tags: ["日记", "家"] };
  assert.equal(matchesTag(row, null), true);
  assert.equal(matchesTag(row, "日记"), true);
  assert.equal(matchesTag(row, "读书"), false);
  assert.equal(matchesTag({ tags: [] }, null), true);
  assert.equal(matchesTag({ tags: [" 日记 "] }, "日记"), true);
});

test("顶行最多四个固定标签，没显示的才算更多", () => {
  assert.deepEqual(rowTags([], []), { visible: [], overflow: false });
  assert.deepEqual(rowTags(["a", "b", "c"], ["a", "b", "c"]), {
    visible: ["a", "b", "c"],
    overflow: false,
  });
  assert.deepEqual(rowTags(["a", "b", "c", "d"], ["a", "b", "c", "d"]), {
    visible: ["a", "b", "c", "d"],
    overflow: false,
  });
  assert.deepEqual(rowTags(["a", "b", "c", "d", "e"], ["a", "b", "c", "d"]), {
    visible: ["a", "b", "c", "d"],
    overflow: true,
  });
});

test("固定集合里已经不存在的标签跳过，不自动补位", () => {
  assert.deepEqual(rowTags(["a", "b", "c", "d", "e"], ["a", "gone", "c"]), {
    visible: ["a", "c"],
    overflow: true,
  });
});

test("固定集合去重且最多取四个", () => {
  assert.deepEqual(rowTags(["a", "b", "c", "d", "e"], ["a", "a", "b"]), {
    visible: ["a", "b"],
    overflow: true,
  });
  assert.deepEqual(rowTags(["a", "b", "c", "d", "e"], ["e", "d", "c", "b", "a"]), {
    visible: ["e", "d", "c", "b"],
    overflow: true,
  });
});

test("store 只有选中值变化时才通知订阅者", () => {
  const store = createTagFilterStore();
  const seen: Array<string | null> = [];
  const off = store.subscribe(() => {
    seen.push(store.get());
  });

  store.set("日记");
  store.set("日记");
  store.set(null);

  assert.deepEqual(seen, ["日记", null]);

  off();
  store.set("读书");
  assert.deepEqual(seen, ["日记", null]);
});

test("还没手动固定时 pins 为 null，默认集合由调用方取前四", () => {
  const store = createTagFilterStore();
  assert.equal(store.pins(), null);
  store.set("日记");
  assert.equal(store.pins(), null);
});

test("点亮一个未固定的标签：追加到当前集合后面", () => {
  const store = createTagFilterStore();
  let notices = 0;
  store.subscribe(() => {
    notices += 1;
  });

  store.togglePin("e", ["a", "b", "c"]);
  assert.deepEqual(store.pins(), ["a", "b", "c", "e"]);
  assert.equal(notices, 1);
});

test("熄灭一个已固定的标签：从集合移除", () => {
  const store = createTagFilterStore();
  store.togglePin("e", ["a", "b", "c"]);
  store.togglePin("b", ["a", "b", "c", "e"]);
  assert.deepEqual(store.pins(), ["a", "c", "e"]);
});

test("熄灭当前正在筛选的标签：选中回全部", () => {
  const store = createTagFilterStore();
  store.set("b");
  store.togglePin("b", ["a", "b", "c"]);
  assert.equal(store.get(), null);
  assert.deepEqual(store.pins(), ["a", "c"]);
});

test("熄灭别的标签不影响当前筛选", () => {
  const store = createTagFilterStore();
  store.set("a");
  store.togglePin("b", ["a", "b", "c"]);
  assert.equal(store.get(), "a");
});

test("已经固定四个时不能再点亮，也不通知", () => {
  const store = createTagFilterStore();
  let notices = 0;
  store.subscribe(() => {
    notices += 1;
  });

  store.togglePin("e", ["a", "b", "c", "d"]);
  assert.equal(store.pins(), null);
  assert.equal(notices, 0);
});

test("取消固定当前筛选标签：选中回全部", () => {
  const store = createTagFilterStore();
  store.set("b");
  store.unpin("b", ["a", "b", "c"]);
  assert.equal(store.get(), null);
  assert.deepEqual(store.pins(), ["a", "c"]);
});

test("取消固定别的标签不影响当前筛选", () => {
  const store = createTagFilterStore();
  store.set("a");
  store.unpin("b", ["a", "b", "c"]);
  assert.equal(store.get(), "a");
  assert.deepEqual(store.pins(), ["a", "c"]);
});

test("手动取消一个后不再自动补位；新 store 回默认前四", () => {
  const store = createTagFilterStore();
  const tags = ["a", "b", "c", "d", "e"];
  store.unpin("b", tags.slice(0, 4));

  const manual = store.pins();
  assert.notEqual(manual, null);
  assert.deepEqual(rowTags(tags, manual ?? []).visible, ["a", "c", "d"]);

  // 刷新页面 = 新 store；没有把固定集合写进 localStorage 或配置。
  const restarted = createTagFilterStore();
  assert.equal(restarted.pins(), null);
  assert.deepEqual(rowTags(tags, restarted.pins() ?? tags.slice(0, 4)).visible, ["a", "b", "c", "d"]);
});

test("固定集合变化也会通知订阅者", () => {
  const store = createTagFilterStore();
  const seen: Array<string[] | null> = [];
  store.subscribe(() => {
    seen.push(store.pins());
  });

  store.togglePin("a", []);
  store.unpin("a", ["a"]);
  assert.deepEqual(seen, [["a"], []]);
});

test("取消不存在的固定标签不改变状态；点亮已固定标签等于取消", () => {
  const store = createTagFilterStore();
  store.unpin("gone", ["a", "b"]);
  assert.equal(store.pins(), null);

  store.togglePin("a", ["a", "b"]);
  assert.deepEqual(store.pins(), ["b"]);
});

test("全库标签更新：仍有同名标签保持选中，最后一篇移除才回全部", () => {
  const store = createTagFilterStore();
  let notices = 0;
  store.subscribe(() => {
    notices += 1;
  });
  store.set("日记");
  notices = 0;

  store.syncAvailable(["日记", "家"]);
  assert.equal(store.get(), "日记");
  assert.equal(notices, 0);

  store.syncAvailable(["家"]);
  assert.equal(store.get(), null);
  assert.equal(notices, 1);

  // 已经是全部时同步空库或别的列表都不通知、不改状态。
  store.syncAvailable([]);
  assert.equal(store.get(), null);
  assert.equal(notices, 1);
});

test("全库标签候选的排序留在 S4，且不修改传入数组", () => {
  const candidates = [
    { tag: "日记", count: 2 },
    { tag: "家", count: 1 },
    { tag: "读书", count: 2 },
  ];
  assert.deepEqual(orderTagCandidates(candidates), ["日记", "读书", "家"]);
  assert.deepEqual(candidates.map((candidate) => candidate.tag), ["日记", "家", "读书"]);
});
