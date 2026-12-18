import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import { noteKey } from "../../shared/target.ts";
import type { Note, NoteTarget } from "../../shared/types.ts";
import { createAutosaveStore } from "./store.ts";
import type { AutosaveDeps, BlockedFailure, SaveFailure, Timers } from "./store.ts";

class FakeTimers implements Timers {
  private seq = 0;
  private now = 0;
  private readonly tasks = new Map<number, { at: number; fn: () => void }>();

  after(fn: () => void, ms: number): unknown {
    this.seq += 1;
    this.tasks.set(this.seq, { at: this.now + ms, fn });
    return this.seq;
  }

  cancel(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= this.now)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) {
        break;
      }
      this.tasks.delete(due[0]);
      due[1].fn();
      await settle();
    }
    await settle();
  }
}

function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function note(overrides: Partial<Note> = {}): Note {
  return {
    id: "n1",
    title: "n1",
    path: "n1.md",
    tags: [],
    body: "V1",
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 111,
    ...overrides,
  };
}

function targetOf(id: string, path = `${id}.md`, baseMtime = 111): NoteTarget {
  return { id, path, baseMtime };
}

function keyOf(id: string, path = `${id}.md`): string {
  return noteKey({ id, path });
}

interface Harness {
  store: ReturnType<typeof createAutosaveStore>;
  drafts: Map<string, string | null>;
  saved: Map<string, string>;
  blocked: Map<string, BlockedFailure | null>;
  saves: { target: NoteTarget; body: string }[];
  createCalls: { key: string; body: string }[];
  reloadCalls: string[];
  migrated: { previous: NoteTarget; created: Note }[];
  reloaded: { previous: NoteTarget; note: Note }[];
  discarded: { target: NoteTarget; note: Note | null }[];
  located: string[];
  timers: FakeTimers;
  respond: (fn: (target: NoteTarget, body: string) => Outcome<Note> | Promise<Outcome<Note>>) => void;
  createCopy: (fn: (key: string, body: string) => Promise<Outcome<Note>>) => void;
  reloadDisk: (fn: (key: string) => Promise<Outcome<Note | null>>) => void;
}

function harness(initial: Record<string, string> = { n1: "V1" }): Harness {
  const drafts = new Map<string, string | null>();
  const saved = new Map<string, string>();
  const blocked = new Map<string, BlockedFailure | null>();
  for (const [id, body] of Object.entries(initial)) {
    const key = keyOf(id);
    drafts.set(key, body);
    saved.set(key, body);
  }
  const saves: { target: NoteTarget; body: string }[] = [];
  const createCalls: { key: string; body: string }[] = [];
  const reloadCalls: string[] = [];
  const migrated: { previous: NoteTarget; created: Note }[] = [];
  const reloaded: { previous: NoteTarget; note: Note }[] = [];
  const discarded: { target: NoteTarget; note: Note | null }[] = [];
  const located: string[] = [];
  const timers = new FakeTimers();
  let responder: (
    target: NoteTarget,
    body: string,
  ) => Outcome<Note> | Promise<Outcome<Note>> = (target, body) => ({
    ok: true,
    data: note({ id: target.id, path: target.path, body, mtime: target.baseMtime + 111 }),
  });
  let copyImpl: ((key: string, body: string) => Promise<Outcome<Note>>) | null = null;
  let reloadImpl: ((key: string) => Promise<Outcome<Note | null>>) | null = null;

  const deps: AutosaveDeps = {
    save: async (target, body) => {
      saves.push({ target: { ...target }, body });
      return responder(target, body);
    },
    draftOf: (key) => {
      if (drafts.has(key)) {
        return drafts.get(key)!;
      }
      return saved.get(key) ?? "";
    },
    blockedFailureOf: (key) => blocked.get(key) ?? null,
    savedOf: (key) => saved.get(key),
    titleOf: (key) => key.split("|")[1] ?? key,
    createCopy: async (key, body) => {
      createCalls.push({ key, body });
      if (copyImpl === null) {
        return { ok: false, code: 0, message: "没有另存实现" };
      }
      return copyImpl(key, body);
    },
    reloadDisk: async (key) => {
      reloadCalls.push(key);
      if (reloadImpl === null) {
        return { ok: false, code: 0, message: "没有重载实现" };
      }
      return reloadImpl(key);
    },
    migrateSavedAs: (previous, created) => {
      migrated.push({ previous, created });
      const oldKey = noteKey(previous);
      const newKey = noteKey(created);
      const draft = drafts.get(oldKey);
      drafts.delete(oldKey);
      drafts.set(newKey, draft ?? created.body);
      saved.set(newKey, created.body);
    },
    applyReloaded: (previous, latest) => {
      reloaded.push({ previous, note: latest });
      const oldKey = noteKey(previous);
      const newKey = noteKey(latest);
      if (oldKey !== newKey) {
        drafts.delete(oldKey);
        saved.delete(oldKey);
      }
      drafts.set(newKey, latest.body);
      saved.set(newKey, latest.body);
    },
    applyDiscarded: (target, latest) => {
      discarded.push({ target: { ...target }, note: latest });
      const key = noteKey(target);
      if (latest === null) {
        drafts.delete(key);
        saved.delete(key);
        return;
      }
      const nextKey = noteKey(latest);
      if (nextKey !== key) {
        const draft = drafts.get(key);
        drafts.delete(key);
        saved.delete(key);
        if (draft !== undefined) {
          drafts.set(nextKey, draft);
        }
      }
      drafts.set(nextKey, latest.body);
      saved.set(nextKey, latest.body);
    },
    locateDraft: (key) => {
      located.push(key);
      return true;
    },
    timers,
  };

  return {
    store: createAutosaveStore(deps),
    drafts,
    saved,
    blocked,
    saves,
    createCalls,
    reloadCalls,
    migrated,
    reloaded,
    discarded,
    located,
    timers,
    respond(fn) {
      responder = fn;
    },
    createCopy(fn) {
      copyImpl = fn;
    },
    reloadDisk(fn) {
      reloadImpl = fn;
    },
  };
}

function newNote(body: string, id = "new", path = "新笔记.md", mtime = 500): Note {
  return note({ id, path, body, mtime, title: "新笔记" });
}

function moveMap<K, V>(map: Map<K, V>, from: K, to: K): void {
  if (map.has(from)) {
    map.set(to, map.get(from)!);
    map.delete(from);
  }
}

function renameExternal(
  h: Harness,
  previous: { id: string; path: string },
  next: NoteTarget,
): string {
  const oldKey = noteKey(previous);
  const newKey = noteKey(next);
  moveMap(h.drafts, oldKey, newKey);
  moveMap(h.saved, oldKey, newKey);
  moveMap(h.blocked, oldKey, newKey);
  h.store.rename(previous, next);
  return newKey;
}

test("#9 多篇失败分别记录：关 A 看 B，B 成功不清 A，A 再失败不重复", async () => {
  const h = harness({ n1: "旧A", n2: "旧B" });
  h.respond(() => ({ ok: false, code: 2002, message: "写不进去" }));
  const keyA = keyOf("n1");
  const keyB = keyOf("n2");
  h.drafts.set(keyA, "新A");
  h.drafts.set(keyB, "新B");
  h.store.touch(targetOf("n1"));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  assert.equal(h.store.failure()?.key, keyA);
  assert.equal(h.saves.length, 4);

  h.store.touch(targetOf("n2"));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  assert.equal(h.store.failure()?.key, keyA, "A 提示仍开着时先显示 A");
  assert.deepEqual(
    h.store.listFailures().map((item) => item.key),
    [keyA, keyB],
  );
  assert.equal(h.saves.length, 8);

  h.store.dismiss();
  assert.equal(h.store.failure()?.key, keyB, "关闭 A 后展示 B");
  assert.equal(h.store.phaseOf(keyA), "failed");

  h.respond((target, body) =>
    target.id === "n2"
      ? { ok: true, data: note({ id: target.id, path: target.path, body, mtime: 222 }) }
      : { ok: false, code: 2002, message: "写不进去" },
  );
  h.store.retry();
  await settle();
  assert.equal(h.store.phaseOf(keyB), "saved");
  assert.equal(h.store.phaseOf(keyA), "failed", "重试 B 成功不清 A 的失败标记");
  assert.deepEqual(
    h.store.listFailures().map((item) => item.key),
    [keyA],
  );
  assert.equal(h.store.failure(), null, "A 已关闭提示，不再弹重复提示");
  assert.equal(await h.store.flush(), false, "A 未保存，整体保存不能通过");
  const afterFlush = h.saves.length;

  // A 再失败：同一目标记录更新，不产生重复项。
  h.respond(() => ({ ok: false, code: 2002, message: "又写不进去" }));
  h.store.present(keyA);
  h.store.retry(keyA);
  for (const wait of [1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  assert.equal(h.saves.length, afterFlush + 3);
  assert.equal(h.store.listFailures().length, 1);
  assert.equal(h.store.listFailures()[0]?.key, keyA);
  assert.equal(h.store.listFailures()[0]?.message, "又写不进去");
  assert.equal(h.store.failure()?.key, keyA);

  h.respond((target, body) => ({
    ok: true,
    data: note({ id: target.id, path: target.path, body, mtime: 333 }),
  }));
  h.store.retry(keyA);
  await settle();
  assert.deepEqual(h.store.listFailures(), []);
  assert.equal(h.store.phaseOf(keyA), "saved");
  assert.equal(await h.store.flush(), true, "A 成功后整体保存才通过");
});

test("#6 2004 外部改动：停止自动重试、保留草稿与磁盘线索，旧基线手动重试/刷新都不发送", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "本地 D");
  const diskV2 = note({ body: "外部 V2", mtime: 222 });
  h.store.observeExternal({ id: "n1", path: "n1.md" }, diskV2);
  h.respond(() => ({ ok: false, code: 2004, message: "这篇笔记被别的程序改过，这次没有保存" }));
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);

  assert.equal(h.saves.length, 1);
  const failure = h.store.failure();
  assert.equal(failure?.kind, "external");
  assert.equal(failure?.code, 2004);
  assert.equal(failure?.disk?.body, "外部 V2");
  assert.equal(h.store.hasConflict(key), true);
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.drafts.get(key), "本地 D");

  await h.timers.advance(60_000);
  assert.equal(h.saves.length, 1, "2004 不使用旧基线自动重试");
  h.store.saveNow(key);
  h.store.retry();
  await settle();
  assert.equal(h.saves.length, 1, "手动重试也不得覆盖");
  assert.equal(await h.store.flush(), false);
  assert.equal(h.saves.length, 1, "关窗/flush 不用旧基线提交");

  h.store.dismiss();
  assert.equal(h.store.failure(), null);
  assert.equal(await h.store.flush(), false, "关闭提示不代表已保存");
  assert.equal(h.saves.length, 1);
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.store.listFailures().length, 1);
});

test("#6 另存：保存本地草稿正文、阻止未决图片、失败保留原状态、成功后登记新 ID/路径", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);
  assert.equal(h.store.failure()?.kind, "external");

  // 未决图片（仍在上传）：阻止另存并提示，不发 Create。
  h.drafts.set(key, null);
  assert.equal(await h.store.saveAs(), false);
  assert.equal(h.createCalls.length, 0);
  assert.notEqual(h.store.failure()?.actionError, null);
  // 上传失败：提示对应图片原因，同样阻止另存。
  h.blocked.set(key, { code: 3003, message: "这张图片打不开，换一张试试" });
  assert.equal(await h.store.saveAs(), false);
  assert.equal(h.createCalls.length, 0);
  assert.equal(h.store.failure()?.actionError, "这张图片打不开，换一张试试");
  h.blocked.delete(key);
  h.drafts.set(key, "本地 D");

  // 新建失败：留在原冲突与草稿。
  h.createCopy(async () => ({ ok: false, code: 2002, message: "建不了" }));
  assert.equal(await h.store.saveAs(), false);
  assert.equal(h.createCalls.at(-1)?.body, "本地 D");
  assert.equal(h.store.failure()?.kind, "external");
  assert.equal(h.store.failure()?.code, 2004);
  assert.equal(h.store.failure()?.actionError, "建不了");
  assert.equal(h.store.failure()?.pendingAction, null);
  assert.equal(h.drafts.get(key), "本地 D");

  // 再次成功：迁到新 ID/路径，旧失败清除，原文件内容不变。
  const created = newNote("本地 D");
  h.createCopy(async (_key, body) => ({ ok: true, data: { ...created, body } }));
  assert.equal(await h.store.saveAs(), true);
  assert.equal(h.createCalls.at(-1)?.body, "本地 D");
  assert.equal(h.migrated.length, 1);
  assert.deepEqual(h.migrated[0]?.previous, target);
  assert.equal(h.migrated[0]?.created.id, "new");
  assert.equal(h.store.hasConflict(key), false);
  assert.equal(h.store.phaseOf(noteKey({ id: "new", path: "新笔记.md" })), "saved");
  assert.equal(h.saved.get(key), "V1", "原文件保持未修改");
  assert.equal(h.store.failure(), null);
});

test("#6 重载：失败不清草稿；成功丢弃本地并读取最新可信版本；磁盘又变化取最新；文件消失转 missing", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);

  h.reloadDisk(async () => ({ ok: false, code: 2003, message: "读不到" }));
  assert.equal(await h.store.reload(), false);
  assert.equal(h.store.failure()?.kind, "external");
  assert.equal(h.store.failure()?.actionError, "读不到");
  assert.equal(h.drafts.get(key), "本地 D");

  const latestV3 = note({ body: "磁盘 V3", mtime: 333 });
  h.reloadDisk(async () => ({ ok: true, data: latestV3 }));
  assert.equal(await h.store.reload(), true);
  assert.equal(h.store.failure(), null);
  assert.equal(h.reloaded.at(-1)?.note.body, "磁盘 V3");
  assert.equal(h.store.phaseOf(key), "saved");
  assert.equal(h.drafts.get(key), "磁盘 V3");
  assert.equal(h.store.hasConflict(key), false);

  // 另一次冲突重载时磁盘又变化：接受重载返回的最新版本。
  const h2 = harness({ n1: "旧" });
  const key2 = keyOf("n1");
  h2.drafts.set(key2, "本地");
  h2.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h2.store.touch(targetOf("n1"));
  await h2.timers.advance(1500);
  h2.reloadDisk(async () => ({ ok: true, data: note({ body: "磁盘 V4", mtime: 444 }) }));
  assert.equal(await h2.store.reload(), true);
  assert.equal(h2.store.phaseOf(key2), "saved");
  assert.equal(h2.drafts.get(key2), "磁盘 V4");

  // 重载时文件已不存在：转 missing，仍保留草稿。
  const h3 = harness({ n1: "旧" });
  const key3 = keyOf("n1");
  h3.drafts.set(key3, "本地");
  h3.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h3.store.touch(targetOf("n1"));
  await h3.timers.advance(1500);
  h3.reloadDisk(async () => ({ ok: true, data: null }));
  assert.equal(await h3.store.reload(), false);
  assert.equal(h3.store.failure()?.kind, "missing");
  assert.equal(h3.store.failure()?.code, 1001);
  assert.equal(h3.drafts.get(key3), "本地");
  assert.equal(h3.store.hasConflict(key3), true);
});

test("#6 1001 文件消失：停止向旧目标提交；另存登记新目标，取消/放弃不重建原文件", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "可抢救草稿");
  h.respond(() => ({ ok: false, code: 1001, message: "这篇笔记已经不在文件夹里了" }));
  h.store.touch(target);
  await h.timers.advance(1500);

  const failure = h.store.failure();
  assert.equal(failure?.kind, "missing");
  assert.equal(failure?.code, 1001);
  assert.equal(h.saves.length, 1);
  await h.timers.advance(60_000);
  assert.equal(h.saves.length, 1, "1001 不自动重试旧目标");
  h.store.saveNow(key);
  h.store.retry(key);
  await h.store.flush();
  await settle();
  assert.equal(h.saves.length, 1, "未处理前不向旧目标提交");

  // 取消（不调用动作）保留本地草稿。
  assert.equal(h.drafts.get(key), "可抢救草稿");
  assert.equal(h.store.phaseOf(key), "failed");

  const created = newNote("可抢救草稿", "saved", "抢救.md", 600);
  h.createCopy(async (_key, body) => ({ ok: true, data: { ...created, body } }));
  assert.equal(await h.store.saveAs(), true);
  assert.equal(h.store.hasConflict(key), false);
  assert.equal(h.store.phaseOf(noteKey({ id: "saved", path: "抢救.md" })), "saved");
  assert.equal(h.saved.get(key), "V1", "不自动重建/修改原文件");
  assert.equal(h.migrated.at(-1)?.created.path, "抢救.md");
});

test("#6 明确放弃才丢弃：dismiss/取消不清草稿，discard 重载最新磁盘并刷新基线/目标版本", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);

  h.store.dismiss();
  assert.equal(h.store.failure(), null);
  assert.equal(h.drafts.get(key), "本地 D");
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.discarded.length, 0);

  const latest = note({ body: "磁盘 V2", mtime: 222 });
  h.reloadDisk(async () => ({ ok: true, data: latest }));
  assert.equal(await h.store.discard(key), true);
  assert.equal(h.store.hasConflict(key), false);
  assert.deepEqual(h.discarded, [{ target, note: latest }]);
  assert.equal(h.drafts.get(key), "磁盘 V2");
  assert.equal(h.store.phaseOf(key), "saved");
  assert.equal(h.store.failure(), null);
  assert.equal(await h.store.flush(), true);
  assert.equal(h.saves.length, 1, "放弃不会写旧目标");

  // 放弃后的目标版本已刷新到磁盘最新版本，下一次编辑保存不再用旧版本撞 2004。
  h.drafts.set(key, "磁盘 V2 改");
  h.respond((_target, body) => ({
    ok: true,
    data: note({ body, mtime: 333 }),
  }));
  h.store.touch(targetOf("n1", "n1.md", 222));
  await h.timers.advance(1500);
  assert.equal(h.saves.at(-1)?.target.baseMtime, 222);
  assert.equal(h.store.phaseOf(key), "saved");
});

test("#6 图片未完成/失败：等待上传完成或提示对应图片，移除失败图片后允许保存", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, null);
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  assert.equal(h.saves.length, 0);
  assert.equal(h.store.failure(), null, "上传中不报失败，保持等待");
  assert.equal(h.store.phaseOf(key), "dirty");

  h.blocked.set(key, { code: 3003, message: "这张图片打不开，换一张试试" });
  h.store.touch(targetOf("n1"));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  assert.equal(h.saves.length, 0);
  assert.equal(h.store.failure()?.kind, "image");
  assert.equal(h.store.failure()?.code, 3003);
  assert.equal(h.store.failure()?.message, "这张图片打不开，换一张试试");

  // 移除失败图片并上传成功后的最新正文：重新编辑清掉该篇失败并保存映射后的正文。
  h.blocked.delete(key);
  h.drafts.set(key, "![图](media/2026/a.png) 正文");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  assert.equal(h.saves.at(-1)?.body, "![图](media/2026/a.png) 正文");
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf(key), "saved");
});

test("#1 草稿持有自己的基线目标：后续 touch 带新缓存版本也不会把保存版本往前挪", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "本地 D");
  h.store.touch(targetOf("n1", "n1.md", 111));
  // 外部元数据更新后缓存版本变了，但草稿基线仍是最初的 111。
  h.store.touch(targetOf("n1", "n1.md", 222));
  await h.timers.advance(1500);
  assert.equal(h.saves.length, 1);
  assert.equal(h.saves[0]?.target.baseMtime, 111);
  assert.equal(h.saves[0]?.body, "本地 D");
});

test("#4 flushTarget：未改过、只初始化过基线的笔记返回可删除且不造假目标", async () => {
  const h = harness();
  const key = keyOf("n1");
  assert.equal(h.store.phaseOf(key), "saved");
  const result = await h.store.flushTarget(key);
  assert.deepEqual(result, { ok: true });
  assert.equal(h.saves.length, 0);
});

test("#4 flushTarget：不等防抖只保存这一篇，返回最新确认目标；B 失败不阻塞 A", async () => {
  const h = harness({ n1: "旧A", n2: "旧B" });
  const keyA = keyOf("n1");
  const keyB = keyOf("n2");
  h.drafts.set(keyA, "新A");
  h.drafts.set(keyB, "新B");
  h.respond((target, body) => {
    if (target.id === "n2") {
      return { ok: false, code: 2002, message: "B 写不进去" };
    }
    return { ok: true, data: note({ id: target.id, path: target.path, body, mtime: 222 }) };
  });
  h.store.touch(targetOf("n2"));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  assert.equal(h.store.phaseOf(keyB), "failed");
  const callsBefore = h.saves.length;

  h.store.touch(targetOf("n1"));
  const result = await h.store.flushTarget(keyA);
  assert.deepEqual(result, {
    ok: true,
    target: { id: "n1", path: "n1.md", baseMtime: 222 },
  });
  assert.equal(h.saves.length, callsBefore + 1);
  assert.equal(h.saves.at(-1)?.body, "新A");
  assert.equal(h.store.phaseOf(keyA), "saved");
  assert.equal(h.store.phaseOf(keyB), "failed", "B 的失败不受影响");
  assert.equal(h.store.listFailures().length, 1);
  // A 的防抖已被取消：再等 1.5 秒不会再发一次。
  await h.timers.advance(1500);
  assert.equal(h.saves.length, callsBefore + 1);
});

test("#4 flushTarget：等待期间再次编辑会补存最新草稿", async () => {
  const drafts = new Map<string, string>([["n1.md|n1", "D1"]]);
  const saved = new Map<string, string>([["n1.md|n1", "V1"]]);
  const saves: string[] = [];
  const timers = new FakeTimers();
  const pendingResolvers: ((value: Outcome<Note>) => void)[] = [];
  const store = createAutosaveStore({
    save: async (target, body) => {
      saves.push(`${body}@${target.baseMtime}`);
      if (saves.length <= 2) {
        return new Promise<Outcome<Note>>((resolve) => {
          pendingResolvers.push(resolve);
        });
      }
      return { ok: true, data: note({ id: target.id, path: target.path, body, mtime: 999 }) };
    },
    draftOf: (key) => drafts.get(key) ?? "",
    savedOf: (key) => saved.get(key),
    titleOf: () => "n1",
    timers,
  });
  store.touch(targetOf("n1"));
  await timers.advance(1500);
  assert.equal(saves.length, 1);

  const flushing = store.flushTarget("n1.md|n1");
  drafts.set("n1.md|n1", "D2");
  pendingResolvers[0]!({ ok: true, data: note({ body: "D1", mtime: 222 }) });
  await settle();
  assert.equal(saves.length, 2);
  assert.equal(saves[1], "D2@222");
  pendingResolvers[1]!({ ok: true, data: note({ body: "D2", mtime: 333 }) });
  const result = await flushing;
  assert.deepEqual(result, {
    ok: true,
    target: { id: "n1", path: "n1.md", baseMtime: 333 },
  });
  assert.equal(drafts.get("n1.md|n1"), "D2");
  assert.equal(store.phaseOf("n1.md|n1"), "saved");
});

test("#4 flushTarget：图片上传中/失败、外部冲突、在途失败都安全停止且退出前不发删除", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, null);
  h.store.touch(targetOf("n1"));
  let result = await h.store.flushTarget(key);
  assert.equal(result.ok, false);
  assert.equal(h.saves.length, 0);
  assert.equal(h.drafts.get(key), null);

  h.blocked.set(key, { code: 3003, message: "这张图片打不开，换一张试试" });
  result = await h.store.flushTarget(key);
  assert.equal(result.ok, false);
  assert.equal(result.code, 3003);
  assert.equal(result.message, "这张图片打不开，换一张试试");

  h.blocked.delete(key);
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  result = await h.store.flushTarget(key);
  assert.equal(result.ok, false);
  assert.equal(result.code, 2004);
  assert.equal(h.store.hasConflict(key), true);
  assert.equal(h.drafts.get(key), "本地 D");
  const calls = h.saves.length;
  result = await h.store.flushTarget(key);
  assert.equal(result.ok, false);
  assert.equal(h.saves.length, calls, "冲突后不再向旧目标提交");
});

test("#4 flushTarget：等待时目标被改名/替换（失效）则停止，不返回成功目标", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "本地 D");
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(() => gate);
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  assert.equal(h.saves.length, 1);

  const flushing = h.store.flushTarget(key);
  const nextTarget = targetOf("n1", "改名.md", 222);
  h.store.rename({ id: "n1", path: "n1.md" }, nextTarget);
  release({ ok: true, data: note({ body: "本地 D", path: "n1.md", mtime: 222 }) });
  const result = await flushing;
  assert.equal(result.ok, false);
  assert.equal(result.target, undefined);
});

test("#4 flushTarget：等待时同路径被替换/忘记目标也停止", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "本地 D");
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(() => gate);
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  const flushing = h.store.flushTarget(key);
  h.store.forget(key);
  release({ ok: true, data: note({ body: "本地 D", mtime: 222 }) });
  const result = await flushing;
  assert.equal(result.ok, false);
  assert.equal(result.target, undefined);
});

test("#4 flushTarget：在途保存失败停止并保留草稿", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "本地 D");
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(() => gate);
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  const flushing = h.store.flushTarget(key);
  release({ ok: false, code: 2002, message: "写不进去" });
  const result = await flushing;
  assert.equal(result.ok, false);
  assert.equal(h.drafts.get(key), "本地 D");
  assert.notEqual(h.store.phaseOf(key), "saved");
});

test("#1 元数据响应冲突进入 #6 后：改元数据/推进版本都不能解除旧冲突或放行保存", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.store.touch(target);
  const disk = note({ body: "外部 V2", mtime: 222 });
  h.store.reportConflict(target, 2004, disk);
  assert.equal(h.store.failure()?.kind, "external");
  assert.equal(h.store.failure()?.disk?.body, "外部 V2");

  // 另一个元数据响应（旧版本成功）不能推进基线；冲突保持。
  h.store.retarget(targetOf("n1", "n1.md", 333));
  h.store.dismiss();
  h.store.reportConflict(target, 2004, disk);
  assert.equal(h.store.failure(), null, "已关闭的冲突提示不因元数据响应重复弹出");
  assert.equal(h.store.hasConflict(key), true);
  assert.equal(h.store.phaseOf(key), "failed");
  h.store.present(key);
  const failure = h.store.failure();
  assert.equal(failure?.kind, "external");
  assert.equal(h.store.hasConflict(key), true);
  h.store.saveNow(key);
  await settle();
  assert.equal(h.saves.length, 0);

  // 重试/刷新不会发送旧基线。
  h.store.retry(key);
  assert.equal(await h.store.flush(), false);
  await settle();
  assert.equal(h.saves.length, 0);

  // 明确重载后才解除。
  const latest = note({ body: "外部 V3", mtime: 444 });
  h.reloadDisk(async () => ({ ok: true, data: latest }));
  assert.equal(await h.store.reload(key), true);
  assert.equal(h.store.hasConflict(key), false);
  assert.equal(h.store.phaseOf(key), "saved");
  assert.equal(h.drafts.get(key), "外部 V3");
});

test("#9 同一篇连续失败更新原因、不重复排队；关闭后仍可再定位", async () => {
  const h = harness();
  const key = keyOf("n1");
  h.drafts.set(key, "新");
  h.respond(() => ({ ok: false, code: 2002, message: "第一次失败" }));
  h.store.touch(targetOf("n1"));
  for (const wait of [1500, 1500, 3000, 6000]) {
    await h.timers.advance(wait);
  }
  const first = h.store.failure();
  assert.equal(first?.message, "第一次失败");
  h.store.dismiss();
  assert.equal(await h.store.flush(), false);
  const failureAfterFlush = h.store.failure();
  assert.ok(failureAfterFlush !== null);
  assert.equal(failureAfterFlush.key, key);
  assert.equal(failureAfterFlush.kind, "io");
  assert.equal(failureAfterFlush.code, 2002);
  assert.equal(failureAfterFlush.message, "第一次失败");
  assert.equal(h.store.listFailures().length, 1);
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.store.present(key), true);
  assert.equal(h.store.failure()?.key, key);
  const record: SaveFailure | null = h.store.failure();
  assert.equal(record?.key, key);
  // 页签已关闭仍能定位未保存草稿，且不会因此视为已保存。
  assert.equal(h.store.locate(key), true);
  assert.deepEqual(h.located, [key]);
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.store.failure()?.key, key);
});

test("#5 放弃前重载失败：保留草稿与冲突，pending 清空并显示 actionError", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);

  let resolveReload!: (outcome: Outcome<Note | null>) => void;
  h.reloadDisk(
    () =>
      new Promise<Outcome<Note | null>>((resolve) => {
        resolveReload = resolve;
      }),
  );
  const discarding = h.store.discard(key);
  assert.equal(h.store.failure()?.pendingAction, "discard");
  resolveReload({ ok: false, code: 2003, message: "读不到" });
  assert.equal(await discarding, false);

  assert.equal(h.store.failure()?.kind, "external");
  assert.equal(h.store.failure()?.pendingAction, null);
  assert.equal(h.store.failure()?.actionError, "读不到");
  assert.equal(h.store.hasConflict(key), true);
  assert.equal(h.drafts.get(key), "本地 D");
  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.discarded.length, 0);
  assert.equal(h.saves.length, 1);
});

test("#5 放弃时文件已不存在：清掉草稿且不回填旧副本，applyDiscarded 收到 null", async () => {
  const h = harness();
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);

  h.reloadDisk(async () => ({ ok: true, data: null }));
  assert.equal(await h.store.discard(key), true);

  assert.equal(h.store.failure(), null);
  assert.equal(h.store.hasConflict(key), false);
  assert.equal(h.drafts.has(key), false);
  assert.deepEqual(h.discarded, [{ target, note: null }]);
  assert.equal(h.store.phaseOf(key), "saved");
  assert.equal(await h.store.flush(), true);
});

test("#3 saveAs 等待回包期间改名：失败/成功都按迁移后新键清理且不误伤其他记录", async () => {
  const h = harness({ n1: "V1", c: "旧C" });
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);
  h.store.reportConflict(targetOf("c"), 2004, null);
  const keyC = keyOf("c");

  let resolveCopy!: (outcome: Outcome<Note>) => void;
  h.createCopy(
    () =>
      new Promise<Outcome<Note>>((resolve) => {
        resolveCopy = resolve;
      }),
  );
  const saving = h.store.saveAs(key);
  assert.equal(h.store.failure()?.pendingAction, "saveAs");

  const nextTarget = targetOf("n1", "改名.md", 222);
  const newKey = renameExternal(h, { id: "n1", path: "n1.md" }, nextTarget);
  resolveCopy({ ok: false, code: 2002, message: "建不了" });
  assert.equal(await saving, false);

  assert.equal(h.store.listFailures().length, 2);
  assert.ok(h.store.listFailures().some((item) => item.key === keyC));
  assert.ok(!h.store.listFailures().some((item) => item.key === key));
  const failed = h.store.listFailures().find((item) => item.key === newKey);
  assert.equal(failed?.pendingAction, null);
  assert.equal(failed?.actionError, "建不了");
  assert.equal(h.drafts.get(newKey), "本地 D");
  assert.equal(h.store.phaseOf(keyC), "failed");

  const created = newNote("本地 D", "new2", "新.md", 600);
  h.createCopy(async () => ({ ok: true, data: created }));
  assert.equal(await h.store.saveAs(newKey), true);
  assert.deepEqual(
    h.store.listFailures().map((item) => item.key),
    [keyC],
  );
  assert.equal(h.store.hasConflict(newKey), false);
  assert.equal(h.store.phaseOf(noteKey(created)), "saved");
  assert.equal(h.migrated.at(-1)?.previous.path, "改名.md");
});

test("#3 reload 等待回包期间改名：失败/成功都按迁移后新键清理且不误伤其他记录", async () => {
  const h = harness({ n1: "V1", c: "旧C" });
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  h.respond(() => ({ ok: false, code: 2004, message: "外部改动" }));
  h.store.touch(target);
  await h.timers.advance(1500);
  h.store.reportConflict(targetOf("c"), 2004, null);
  const keyC = keyOf("c");

  let resolveReload!: (outcome: Outcome<Note | null>) => void;
  h.reloadDisk(
    () =>
      new Promise<Outcome<Note | null>>((resolve) => {
        resolveReload = resolve;
      }),
  );
  const reloading = h.store.reload(key);
  assert.equal(h.store.failure()?.pendingAction, "reload");
  const nextTarget = targetOf("n1", "改名.md", 222);
  const newKey = renameExternal(h, { id: "n1", path: "n1.md" }, nextTarget);
  resolveReload({ ok: false, code: 2003, message: "读不到" });
  assert.equal(await reloading, false);

  const failed = h.store.listFailures().find((item) => item.key === newKey);
  assert.equal(failed?.pendingAction, null);
  assert.equal(failed?.actionError, "读不到");
  assert.equal(failed?.kind, "external");
  assert.ok(!h.store.listFailures().some((item) => item.key === key));
  assert.ok(h.store.listFailures().some((item) => item.key === keyC));
  assert.equal(h.drafts.get(newKey), "本地 D");

  const latest = note({ id: "n1", path: "改名.md", body: "磁盘 V3", mtime: 333 });
  h.reloadDisk(async () => ({ ok: true, data: latest }));
  assert.equal(await h.store.reload(newKey), true);
  assert.deepEqual(
    h.store.listFailures().map((item) => item.key),
    [keyC],
  );
  assert.equal(h.store.hasConflict(newKey), false);
  assert.equal(h.store.phaseOf(newKey), "saved");
  assert.equal(h.drafts.get(newKey), "磁盘 V3");
  assert.equal(h.store.phaseOf(keyC), "failed");
});

test("#4 SaveBody 在途期间外部线索到达：成功回包不推进版本、不清线索，转入 external 冲突", async () => {
  const h = harness({ n1: "V1" });
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  let release!: (outcome: Outcome<Note>) => void;
  h.respond(
    () =>
      new Promise<Outcome<Note>>((resolve) => {
        release = resolve;
      }),
  );
  h.store.touch(target);
  await h.timers.advance(1500);
  assert.equal(h.saves.length, 1);

  const external = note({ body: "外部 V2", mtime: 333 });
  h.store.observeExternal({ id: "n1", path: "n1.md" }, external);
  release({ ok: true, data: note({ body: "本地 D", mtime: 222 }) });
  await settle();

  assert.equal(h.store.phaseOf(key), "failed");
  const failure = h.store.failure();
  assert.equal(failure?.kind, "external");
  assert.equal(failure?.code, 2004);
  assert.equal(failure?.disk?.body, "外部 V2");
  assert.equal(failure?.pendingAction, null);
  assert.equal(h.saved.get(key), "V1");
  assert.equal(h.drafts.get(key), "本地 D");
  assert.equal(h.store.hasConflict(key), true);
  const saves = h.saves.length;
  await h.timers.advance(60_000);
  assert.equal(h.saves.length, saves);
  h.store.saveNow(key);
  await settle();
  assert.equal(h.saves.length, saves);
});

test("#4 SaveBody 在途期间元数据事件推进目标版本：成功回包不覆盖新目标，转入 external 冲突", async () => {
  const h = harness({ n1: "V1" });
  const key = keyOf("n1");
  const target = targetOf("n1");
  h.drafts.set(key, "本地 D");
  let release!: (outcome: Outcome<Note>) => void;
  h.respond(
    () =>
      new Promise<Outcome<Note>>((resolve) => {
        release = resolve;
      }),
  );
  h.store.touch(target);
  await h.timers.advance(1500);

  h.store.retarget(targetOf("n1", "n1.md", 333));
  release({ ok: true, data: note({ body: "本地 D", mtime: 222 }) });
  await settle();

  assert.equal(h.store.phaseOf(key), "failed");
  assert.equal(h.store.failure()?.kind, "external");
  assert.equal(h.store.failure()?.code, 2004);
  assert.equal(h.saved.get(key), "V1");
  assert.equal(h.store.hasConflict(key), true);
});
