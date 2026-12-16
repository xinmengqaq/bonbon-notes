import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { Note } from "../../shared/types.ts";
import { createFormStore } from "./store.ts";
import type { CreateNote, SaveMeta } from "./store.ts";

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    title: "四月",
    path: "四月.md",
    tags: ["日记", "家里"],
    body: "正文",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const unusedCreate: CreateNote = async () => {
  throw new Error("这个用例不该调 Create");
};

const unusedSaveMeta: SaveMeta = async () => {
  throw new Error("这个用例不该调 UpdateMeta");
};

const CLOSED = {
  open: false,
  mode: "edit",
  id: "",
  title: "",
  tags: [],
  tagDraft: "",
  cover: "",
  coverData: null,
  coverPreview: null,
  pending: false,
  error: null,
  errorField: null,
};

test("打开时用当前副本预填标题、标签气泡和现有封面", () => {
  const store = createFormStore(unusedCreate, async () => ({ ok: true, data: note() }));

  store.open(note({ cover: "covers/n1-abc.png" }));

  assert.deepEqual(store.get(), {
    open: true,
    mode: "edit",
    id: "n1",
    title: "四月",
    tags: ["日记", "家里"],
    tagDraft: "",
    cover: "covers/n1-abc.png",
    coverData: null,
    coverPreview: null,
    pending: false,
    error: null,
    errorField: null,
  });
});

test("打开新建：标题、标签、草稿、封面都是空的，模式是 create", () => {
  const store = createFormStore(unusedCreate, unusedSaveMeta);

  store.openCreate();

  assert.deepEqual(store.get(), {
    open: true,
    mode: "create",
    id: "",
    title: "",
    tags: [],
    tagDraft: "",
    cover: "",
    coverData: null,
    coverPreview: null,
    pending: false,
    error: null,
    errorField: null,
  });
});

test("确认 draft 后变成一个标签，trim 并清空输入框", () => {
  const store = createFormStore(unusedCreate, async () => ({ ok: true, data: note() }));

  store.open(note());
  store.setTagDraft("  工作  ");
  store.addTag();

  assert.deepEqual(store.get().tags, ["日记", "家里", "工作"]);
  assert.equal(store.get().tagDraft, "");
});

test("空 draft 和完全相同的标签都不加", () => {
  const store = createFormStore(unusedCreate, async () => ({ ok: true, data: note() }));

  store.open(note());
  store.setTagDraft("   ");
  store.addTag();
  assert.deepEqual(store.get().tags, ["日记", "家里"]);

  store.setTagDraft("日记");
  store.addTag();
  assert.deepEqual(store.get().tags, ["日记", "家里"]);
});

test("删除指定气泡；越界索引不动", () => {
  const store = createFormStore(unusedCreate, async () => ({ ok: true, data: note() }));

  store.open(note());
  store.removeTag(0);
  assert.deepEqual(store.get().tags, ["家里"]);

  store.removeTag(9);
  assert.deepEqual(store.get().tags, ["家里"]);
});

test("提交把气泡数组原样发出，成功后关闭并返回 created: false", async () => {
  const calls: { id: string; title: string; tags: string[] }[] = [];
  const store = createFormStore(unusedCreate, async (input) => {
    calls.push(input);
    return { ok: true, data: note() };
  });

  store.open(note());
  store.setTitle("四月手记");
  store.setTagDraft("春天");
  store.addTag();
  store.removeTag(0);
  const result = await store.submit();

  assert.deepEqual(calls, [{ id: "n1", title: "四月手记", tags: ["家里", "春天"] }]);
  assert.deepEqual(result, { note: note(), created: false });
  assert.deepEqual(store.get(), CLOSED);
});

test("新建提交只发标题和标签，成功后返回 created: true 和这篇笔记", async () => {
  const created = note({ id: "n2", title: "新的一页", path: "新的一页.md", body: "", tags: ["春"] });
  const calls: { title: string; tags: string[] }[] = [];
  const store = createFormStore(async (input) => {
    calls.push(input);
    return { ok: true, data: created };
  }, unusedSaveMeta);

  store.openCreate();
  store.setTitle("新的一页");
  store.setTagDraft("春");
  store.addTag();
  const result = await store.submit();

  assert.deepEqual(calls, [{ title: "新的一页", tags: ["春"] }]);
  assert.deepEqual(result, { note: created, created: true });
  assert.deepEqual(store.get(), CLOSED);
});

test("草稿没按回车就提交：草稿作为最后一个标签带上", async () => {
  const calls: { id: string; title: string; tags: string[] }[] = [];
  const store = createFormStore(unusedCreate, async (input) => {
    calls.push(input);
    return { ok: true, data: note() };
  });

  store.open(note());
  store.setTagDraft("  春天  ");
  await store.submit();

  assert.deepEqual(calls, [{ id: "n1", title: "四月", tags: ["日记", "家里", "春天"] }]);
});

test("标签全部删完，提交发空数组", async () => {
  const calls: { id: string; title: string; tags: string[] }[] = [];
  const store = createFormStore(unusedCreate, async (input) => {
    calls.push(input);
    return { ok: true, data: note() };
  });

  store.open(note());
  store.removeTag(1);
  store.removeTag(0);
  await store.submit();

  assert.deepEqual(calls, [{ id: "n1", title: "四月", tags: [] }]);
});

test("提交失败保持打开，把后端文案放在表单里；改输入就清掉", async () => {
  const store = createFormStore(unusedCreate, async () => ({
    ok: false,
    code: 1002,
    message: "给这一页起个名字",
  }));

  store.open(note());
  store.setTitle("");
  const result = await store.submit();

  assert.equal(result, null);
  assert.equal(store.get().open, true);
  assert.equal(store.get().pending, false);
  assert.equal(store.get().error, "给这一页起个名字");
  assert.equal(store.get().errorField, "title");

  store.setTitle("四月");
  assert.equal(store.get().error, null);
  assert.equal(store.get().errorField, null);
});

test("新建失败保持打开并显示后端文案，返回 null", async () => {
  const store = createFormStore(async () => ({
    ok: false,
    code: 1003,
    message: "标题不能超过 80 个字符",
  }), unusedSaveMeta);

  store.openCreate();
  store.setTitle("很长".repeat(41));
  const result = await store.submit();

  assert.equal(result, null);
  assert.equal(store.get().open, true);
  assert.equal(store.get().mode, "create");
  assert.equal(store.get().pending, false);
  assert.equal(store.get().error, "标题不能超过 80 个字符");
  assert.equal(store.get().errorField, "title");
});

test("标签被拒绝时错误归到标签字段，删掉标签就清掉", async () => {
  const store = createFormStore(async () => ({
    ok: false,
    code: 1004,
    message: "标签不能超过 24 个字符",
  }), unusedSaveMeta);

  store.openCreate();
  store.setTitle("超长");
  store.setTagDraft("很长".repeat(13));
  store.addTag();
  const result = await store.submit();

  assert.equal(result, null);
  assert.equal(store.get().error, "标签不能超过 24 个字符");
  assert.equal(store.get().errorField, "tags");

  store.removeTag(0);
  assert.equal(store.get().error, null);
  assert.equal(store.get().errorField, null);
});

test("请求没回来时不能重复提交、不能关闭，也不能改标签和标题", async () => {
  const gate = deferred<Outcome<Note>>();
  let calls = 0;
  const store = createFormStore(unusedCreate, () => {
    calls += 1;
    return gate.promise;
  });

  store.open(note());
  store.setTitle("新标题");
  store.setTagDraft("春天");
  store.addTag();
  const first = store.submit();

  assert.equal(store.get().pending, true);
  store.setTagDraft("别的");
  store.setTitle("别的");
  store.removeTag(0);
  store.addTag();
  const second = store.submit();
  store.close();
  assert.equal(calls, 1);
  assert.equal(store.get().open, true);
  assert.equal(store.get().title, "新标题");
  assert.deepEqual(store.get().tags, ["日记", "家里", "春天"]);
  assert.equal(store.get().tagDraft, "");

  gate.resolve({ ok: true, data: note() });
  await first;
  assert.equal(await second, null);

  assert.equal(calls, 1);
  assert.equal(store.get().open, false);
});

test("关闭清掉整份状态", () => {
  const store = createFormStore(unusedCreate, async () => ({ ok: true, data: note() }));

  store.open(note());
  store.setTitle("改过的");
  store.setTagDraft("别的");
  store.addTag();
  store.close();

  assert.deepEqual(store.get(), CLOSED);
});

test("关闭时提交不发请求，返回 null", async () => {
  let calls = 0;
  const store = createFormStore(unusedCreate, async () => {
    calls += 1;
    return { ok: true, data: note() };
  });

  assert.equal(await store.submit(), null);
  assert.equal(calls, 0);
});

test("选封面：预览用 data URL，提交带去掉前缀的 base64", async () => {
  const calls: { id: string; title: string; tags: string[]; cover?: { data: string } }[] = [];
  const store = createFormStore(
    unusedCreate,
    async (input) => {
      calls.push(input);
      return { ok: true, data: note({ cover: "covers/n1-new.png" }) };
    },
    async () => "data:image/png;base64,QUJD",
  );

  store.open(note({ cover: "covers/n1-old.png" }));
  await store.setCover(new File(["image"], "新封面.png", { type: "image/png" }));

  assert.equal(store.get().coverPreview, "data:image/png;base64,QUJD");
  assert.equal(store.get().coverData, "QUJD");
  assert.equal(store.get().cover, "covers/n1-old.png");

  await store.submit();
  assert.deepEqual(calls, [
    { id: "n1", title: "四月", tags: ["日记", "家里"], cover: { data: "QUJD" } },
  ]);
});

test("没选新封面时提交不带 cover 字段", async () => {
  const calls: { id: string; title: string; tags: string[]; cover?: { data: string } }[] = [];
  const store = createFormStore(unusedCreate, async (input) => {
    calls.push(input);
    return { ok: true, data: note() };
  });

  store.open(note({ cover: "covers/n1-old.png" }));
  await store.submit();

  assert.deepEqual(calls, [{ id: "n1", title: "四月", tags: ["日记", "家里"] }]);
});

test("去掉封面：预览清空，提交发空串", async () => {
  const calls: { id: string; title: string; tags: string[]; cover?: { data: string } }[] = [];
  const store = createFormStore(unusedCreate, async (input) => {
    calls.push(input);
    return { ok: true, data: note() };
  });

  store.open(note({ cover: "covers/n1-old.png" }));
  store.clearCover();

  assert.equal(store.get().cover, "");
  assert.equal(store.get().coverData, "");
  assert.equal(store.get().coverPreview, null);

  await store.submit();
  assert.deepEqual(calls, [
    { id: "n1", title: "四月", tags: ["日记", "家里"], cover: { data: "" } },
  ]);
});

test("读图失败：错误归封面，不破坏现有封面，也不提交新图", async () => {
  const store = createFormStore(
    unusedCreate,
    async () => ({ ok: true, data: note() }),
    async () => {
      throw new Error("broken");
    },
  );

  store.open(note({ cover: "covers/n1-old.png" }));
  await store.setCover(new File(["image"], "坏图.png", { type: "image/png" }));

  assert.equal(store.get().error, "这张图片打不开，换一张试试");
  assert.equal(store.get().errorField, "cover");
  assert.equal(store.get().coverData, null);
  assert.equal(store.get().coverPreview, null);
  assert.equal(store.get().cover, "covers/n1-old.png");
});

test("3001 / 3003 都显示在封面下", async () => {
  for (const code of [3001, 3003]) {
    const store = createFormStore(unusedCreate, async () => ({
      ok: false,
      code,
      message: "这张图不行",
    }));

    store.open(note());
    await store.submit();

    assert.equal(store.get().open, true);
    assert.equal(store.get().error, "这张图不行");
    assert.equal(store.get().errorField, "cover");
  }
});

test("读图还没回来就关了弹窗：结果丢掉", async () => {
  const gate = deferred<string>();
  const store = createFormStore(unusedCreate, unusedSaveMeta, () => gate.promise);

  store.open(note());
  const pending = store.setCover(new File(["image"], "a.png", { type: "image/png" }));
  store.close();
  gate.resolve("data:image/png;base64,QUJD");
  await pending;

  assert.deepEqual(store.get(), CLOSED);
});

test("读图还没回来就点保存：等图读完再带上封面", async () => {
  const gate = deferred<string>();
  const calls: { id: string; title: string; tags: string[]; cover?: { data: string } }[] = [];
  const store = createFormStore(
    unusedCreate,
    async (input) => {
      calls.push(input);
      return { ok: true, data: note() };
    },
    () => gate.promise,
  );

  store.open(note());
  void store.setCover(new File(["image"], "新封面.png", { type: "image/png" }));
  const saving = store.submit();
  await Promise.resolve();
  assert.equal(calls.length, 0);

  gate.resolve("data:image/png;base64,QUJD");
  await saving;

  assert.deepEqual(calls, [
    { id: "n1", title: "四月", tags: ["日记", "家里"], cover: { data: "QUJD" } },
  ]);
});

test("读图失败后保存：不发请求、弹窗不关、错误留在封面下", async () => {
  let calls = 0;
  const store = createFormStore(
    unusedCreate,
    async () => {
      calls += 1;
      return { ok: true, data: note() };
    },
    async () => {
      throw new Error("broken");
    },
  );

  store.open(note());
  await store.setCover(new File(["image"], "坏图.png", { type: "image/png" }));
  const result = await store.submit();

  assert.equal(result, null);
  assert.equal(calls, 0);
  assert.equal(store.get().open, true);
  assert.equal(store.get().pending, false);
  assert.equal(store.get().error, "这张图片打不开，换一张试试");
  assert.equal(store.get().errorField, "cover");
});

test("读图失败后点去掉，可以正常保存空封面", async () => {
  const calls: { id: string; title: string; tags: string[]; cover?: { data: string } }[] = [];
  const store = createFormStore(
    unusedCreate,
    async (input) => {
      calls.push(input);
      return { ok: true, data: note() };
    },
    async () => {
      throw new Error("broken");
    },
  );

  store.open(note({ cover: "covers/n1-old.png" }));
  await store.setCover(new File(["image"], "坏图.png", { type: "image/png" }));
  store.clearCover();
  await store.submit();

  assert.deepEqual(calls, [
    { id: "n1", title: "四月", tags: ["日记", "家里"], cover: { data: "" } },
  ]);
});

test("读图还没回来就换了另一篇：结果不落进新表单", async () => {
  const gate = deferred<string>();
  const store = createFormStore(unusedCreate, unusedSaveMeta, () => gate.promise);

  store.open(note());
  const pending = store.setCover(new File(["image"], "a.png", { type: "image/png" }));
  store.open(note({ id: "n2", title: "初雪", path: "初雪.md" }));
  gate.resolve("data:image/png;base64,QUJD");
  await pending;

  assert.equal(store.get().id, "n2");
  assert.equal(store.get().coverData, null);
  assert.equal(store.get().coverPreview, null);
  assert.equal(store.get().error, null);
});
