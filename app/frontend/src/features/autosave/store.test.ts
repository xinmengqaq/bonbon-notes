import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import { noteKey, parseNoteKey } from "../../shared/target.ts";
import type { Note, NoteTarget } from "../../shared/types.ts";
import { createAutosaveStore } from "./store.ts";
import type { AutosaveDeps, SaveFailure, Timers } from "./store.ts";

function targetOf(id: string): NoteTarget {
  return { id, path: `${id}.md`, baseMtime: 1 };
}

function keyOf(id: string): string {
  return noteKey(targetOf(id));
}

function idOf(key: string): string {
  return parseNoteKey(key)?.id ?? key;
}

function failureOf(
  id: string,
  message: string,
  overrides: Partial<SaveFailure> = {},
): SaveFailure {
  return {
    key: keyOf(id),
    id,
    path: `${id}.md`,
    title: id,
    message,
    code: 0,
    kind: "io",
    disk: null,
    acknowledged: false,
    pendingAction: null,
    actionError: null,
    ...overrides,
  };
}

/** 手动时钟：测试里一眼能看出 1.5s / 3s / 6s 的间隔。 */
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

function note(id: string, body: string): Note {
  return {
    id,
    title: id,
    path: `${id}.md`,
    tags: [],
    body,
    created: "2026-12-01T09:00:00Z",
    updated: "2026-12-01T09:00:00Z",
    mtime: 1,
  };
}

interface Harness {
  store: ReturnType<typeof createAutosaveStore>;
  drafts: Map<string, string | null>;
  reasons: Map<string, string>;
  saved: Map<string, string>;
  calls: { id: string; body: string }[];
  targets: NoteTarget[];
  timers: FakeTimers;
  respond: (outcome: Outcome<Note> | Promise<Outcome<Note>>) => void;
}

function harness(initial: Record<string, string> = { n1: "旧" }): Harness {
  const drafts = new Map<string, string | null>(Object.entries(initial));
  const reasons = new Map<string, string>();
  const saved = new Map<string, string>(Object.entries(initial));
  const calls: { id: string; body: string }[] = [];
  const targets: NoteTarget[] = [];
  const timers = new FakeTimers();
  let responder: (target: NoteTarget, body: string) => Outcome<Note> | Promise<Outcome<Note>> = (
    target,
    body,
  ) => ({
    ok: true,
    data: { ...note(target.id, body), path: target.path },
  });

  const deps: AutosaveDeps = {
    save: async (target, body) => {
      targets.push(target);
      calls.push({ id: target.id, body });
      return responder(target, body);
    },
    draftOf: (key) => {
      const id = idOf(key);
      return drafts.has(id) ? drafts.get(id)! : "";
    },
    blockedReasonOf: (key) => reasons.get(idOf(key)) ?? null,
    savedOf: (key) => saved.get(idOf(key)),
    titleOf: (key) => idOf(key),
    timers,
  };

  return {
    store: createAutosaveStore(deps),
    drafts,
    reasons,
    saved,
    calls,
    targets,
    timers,
    respond(outcome) {
      responder = () => outcome;
    },
  };
}

test("停止输入 1.5 秒才发；期间再输入就重新计时，发的是最新正文", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");

  await h.timers.advance(1499);
  assert.equal(h.calls.length, 0);

  await h.timers.advance(1);
  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("输入另一篇时两篇各存各的正文", async () => {
  const h = harness({ n1: "甲", n2: "乙" });
  h.drafts.set("n1", "甲改");
  h.drafts.set("n2", "乙改");
  h.store.touch(targetOf("n1"));
  h.store.touch(targetOf("n2"));

  await h.timers.advance(1500);

  assert.deepEqual(h.calls.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "n1", body: "甲改" },
    { id: "n2", body: "乙改" },
  ]);
});

test("Ctrl+S 立刻发，不等 1.5 秒", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.saveNow(keyOf("n1"), targetOf("n1"));
  await settle();

  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
  assert.deepEqual(h.targets, [targetOf("n1")]);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("改回原样不产生请求", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));
  h.drafts.set("n1", "旧");
  h.store.touch(targetOf("n1"));

  await h.timers.advance(1500);

  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("图片还在上传：正文为 null 时不发请求、不标失败，上传完再 touch", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.store.touch(targetOf("n1"));

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");
  assert.equal(h.store.failure(), null);

  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
});

test("图片上传失败：null 带原因，按保存失败重试三次后弹框", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.reasons.set("n1", "图片太大了，换一张小一点的");
  h.store.touch(targetOf("n1"));

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");

  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "failed");
  assert.deepEqual(
    h.store.failure(),
    failureOf("n1", "图片太大了，换一张小一点的", { kind: "image" }),
  );
});

test("flush 遇到没上传完的图片：回 false，不排重试，也不弹框", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.store.touch(targetOf("n1"));

  assert.equal(await h.store.flush(), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");
});

test("flush 遇到上传失败：标失败并回 false，记录原因", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.reasons.set("n1", "这张图片打不开，换一张试试");
  h.store.touch(targetOf("n1"));

  assert.equal(await h.store.flush(), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "failed");
  assert.deepEqual(
    h.store.failure(),
    failureOf("n1", "这张图片打不开，换一张试试", { kind: "image" }),
  );
});

test("失败按 1.5s / 3s / 6s 重试三次，之后弹确认框并停下", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");

  await h.timers.advance(1499);
  assert.equal(h.calls.length, 1);
  await h.timers.advance(1);
  assert.equal(h.calls.length, 2);

  await h.timers.advance(3000);
  assert.equal(h.calls.length, 3);

  await h.timers.advance(6000);
  assert.equal(h.calls.length, 4);
  assert.equal(h.store.phaseOf(keyOf("n1")), "failed");
  assert.deepEqual(
    h.store.failure(),
    failureOf("n1", "写不进去", { code: 2002 }),
  );

  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 4);
});

test("保存期间又输入：成功后不能清掉脏标记，稍后把新正文再存一次", async () => {
  const h = harness();
  let release!: (value: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(gate);
  h.drafts.set("n1", "第一次");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saving");

  h.drafts.set("n1", "第二次");
  h.store.touch(targetOf("n1"));
  release({ ok: true, data: note("n1", "第一次") });
  await settle();

  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");
  // 第二次保存的回包必须与本次发出的正文一致，不能沿用第一次的旧响应。
  h.respond({ ok: true, data: note("n1", "第二次") });
  await h.timers.advance(1500);
  assert.deepEqual(h.calls.map((call) => call.body), ["第一次", "第二次"]);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("确认框重试：立刻再存，成功就清掉失败状态", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.notEqual(h.store.failure(), null);

  h.respond({ ok: true, data: note("n1", "新") });
  h.store.retry();
  await settle();

  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("确认框取消：对话框收起，未保存标记还在，不自动重试", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);

  h.store.dismiss();
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf(keyOf("n1")), "failed");

  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 4);
});

test("flush：把脏的立刻写完，全部成功才回 true", async () => {
  const h = harness({ n1: "甲", n2: "乙" });
  h.drafts.set("n1", "甲改");
  h.drafts.set("n2", "乙改");
  h.store.touch(targetOf("n1"));
  h.store.touch(targetOf("n2"));

  const ok = await h.store.flush();

  assert.equal(ok, true);
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
  assert.equal(h.store.phaseOf(keyOf("n2")), "saved");
});

test("flush 失败：回 false，记录对应错误，不排重试", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch(targetOf("n1"));

  const ok = await h.store.flush();

  assert.equal(ok, false);
  assert.deepEqual(h.store.failure(), failureOf("n1", "写不进去", { code: 2002 }));
  assert.equal(h.store.phaseOf(keyOf("n1")), "failed");

  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 1);
});

test("没改过的一篇是已保存，不会排请求", async () => {
  const h = harness();
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);

  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
});

test("flush 遇到正在保存的一篇：等它完成，再把期间新输入的正文存一次", async () => {
  const drafts = new Map<string, string>([["n1", "旧"]]);
  const saved = new Map<string, string>([["n1", "旧"]]);
  const calls: string[] = [];
  const timers = new FakeTimers();
  let release!: (value: Outcome<Note>) => void;
  const first = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  let count = 0;
  const store = createAutosaveStore({
    save: async (target, body) => {
      calls.push(body);
      count += 1;
      return count === 1 ? first : { ok: true, data: note(target.id, body) };
    },
    draftOf: (key) => drafts.get(idOf(key)) ?? "",
    savedOf: (key) => saved.get(idOf(key)),
    titleOf: (key) => idOf(key),
    timers,
  });

  drafts.set("n1", "第一次");
  store.touch(targetOf("n1"));
  await timers.advance(1500);
  drafts.set("n1", "第二次");

  const flushed = store.flush();
  release({ ok: true, data: note("n1", "第一次") });

  assert.equal(await flushed, true);
  assert.deepEqual(calls, ["第一次", "第二次"]);
  assert.equal(store.phaseOf(keyOf("n1")), "saved");
});

test("forget：清掉还没到点的定时器与失败框，删掉的篇不再发保存", async () => {
  const h = harness({ n1: "旧", n2: "旧" });
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新1");
  h.store.touch(targetOf("n1"));
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.deepEqual(h.store.failure(), failureOf("n1", "写不进去", { code: 2002 }));

  h.respond({ ok: true, data: note("n2", "新2") });
  h.drafts.set("n2", "新2");
  h.store.touch(targetOf("n2"));

  // 删除后编辑器与副本里都没有这两篇；forget 把失败框和 n2 的定时器一起撤掉。
  h.drafts.delete("n1");
  h.saved.delete("n1");
  h.drafts.delete("n2");
  h.saved.delete("n2");
  h.store.forget(keyOf("n1"));
  h.store.forget(keyOf("n2"));

  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
  assert.equal(h.store.phaseOf(keyOf("n2")), "saved");

  const calls = h.calls.length;
  await h.timers.advance(60_000);
  assert.equal(h.calls.length, calls);
});

test("askClose 等用户回答：三个回答都原样交回，只有重试留下关窗流程", async () => {
  const choices = ["retry", "close", "cancel"] as const;

  for (const choice of choices) {
    const h = harness();
    assert.equal(h.store.closePrompt(), false);
    assert.equal(h.store.closeInProgress(), false);

    const answer = h.store.askClose();
    assert.equal(h.store.closePrompt(), true);
    assert.equal(h.store.closeInProgress(), true);

    h.store.answerClose(choice);
    assert.equal(await answer, choice);
    assert.equal(h.store.closePrompt(), false);
    assert.equal(h.store.closeInProgress(), choice === "retry");
  }
});

test("重试只收起确认框，关窗流程延续到下一次回答", async () => {
  const h = harness();
  h.store.askClose();
  h.store.answerClose("retry");

  assert.equal(h.store.closePrompt(), false);
  assert.equal(h.store.closeInProgress(), true);

  // 第二次 flush 还失败，后端再问一次：仍是同一段关窗流程。
  const second = h.store.askClose();
  assert.equal(h.store.closePrompt(), true);
  assert.equal(h.store.closeInProgress(), true);

  h.store.answerClose("cancel");
  assert.equal(await second, "cancel");
  assert.equal(h.store.closePrompt(), false);
  assert.equal(h.store.closeInProgress(), false);
});

test("askClose 重复调用：旧的按 cancel 收尾，新的继续等，流程不断", async () => {
  const h = harness();
  const first = h.store.askClose();
  const second = h.store.askClose();

  assert.equal(await first, "cancel");
  assert.equal(h.store.closePrompt(), true);
  assert.equal(h.store.closeInProgress(), true);

  h.store.answerClose("close");
  assert.equal(await second, "close");
  assert.equal(h.store.closePrompt(), false);
  assert.equal(h.store.closeInProgress(), false);
});

test("askClose 与 answerClose 都会通知订阅，框才能跟着出现和收起", async () => {
  const h = harness();
  let calls = 0;
  const unsubscribe = h.store.subscribe(() => {
    calls += 1;
  });

  const answer = h.store.askClose();
  assert.equal(calls, 1);
  assert.equal(h.store.closeInProgress(), true);

  h.store.answerClose("cancel");
  assert.equal(await answer, "cancel");
  assert.equal(calls, 2);
  assert.equal(h.store.closeInProgress(), false);

  unsubscribe();
});

test("dispose：没回答的确认框按 cancel 收尾，关窗流程也结束", async () => {
  const h = harness();
  const answer = h.store.askClose();
  h.store.dispose();

  assert.equal(await answer, "cancel");
  assert.equal(h.store.closePrompt(), false);
  assert.equal(h.store.closeInProgress(), false);
  assert.equal(await h.store.askClose(), "cancel");
  assert.equal(h.store.closeInProgress(), false);

  // 重试后的空档里 dispose，也要把流程收掉。
  const gap = harness();
  gap.store.askClose();
  gap.store.answerClose("retry");
  assert.equal(gap.store.closePrompt(), false);
  assert.equal(gap.store.closeInProgress(), true);
  gap.store.dispose();
  assert.equal(gap.store.closeInProgress(), false);
});

test("acceptExternal：外部正文成为新基线，取消待保存定时器，不再发保存", async () => {
  const h = harness({ n1: "旧" });
  h.drafts.set("n1", "草稿");
  h.store.touch(targetOf("n1"));
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");

  // app 在外部改动无草稿冲突时同时更新了编辑器和自动保存基线。
  h.drafts.set("n1", "外部新");
  h.store.acceptExternal(targetOf("n1"), "外部新");

  assert.equal(h.store.phaseOf(keyOf("n1")), "saved");
  await h.timers.advance(2000);
  assert.equal(h.calls.length, 0);
});

test("同 id 多路径草稿各用捕获目标保存，改名迁移与 retarget 都不丢草稿归属", async () => {
  const timers = new FakeTimers();
  const drafts = new Map<string, string>();
  const saved = new Map<string, string>();
  const saves: { target: NoteTarget; body: string }[] = [];
  const target = (path: string, baseMtime = 111): NoteTarget => ({
    id: "same",
    path,
    baseMtime,
  });
  const initialA = target("a.md");
  const initialB = target("b.md");
  drafts.set(noteKey(initialA), "a旧");
  drafts.set(noteKey(initialB), "b旧");
  saved.set(noteKey(initialA), "a旧");
  saved.set(noteKey(initialB), "b旧");

  const store = createAutosaveStore({
    save: async (given, body) => {
      saves.push({ target: given, body });
      saved.set(noteKey(given), body);
      return {
        ok: true,
        data: {
          id: given.id,
          title: "同名",
          path: given.path,
          tags: [],
          body,
          created: "2026-12-01T09:00:00Z",
          updated: "2026-12-01T09:00:00Z",
          mtime: given.baseMtime + 1,
        },
      };
    },
    draftOf: (key) => drafts.get(key) ?? "",
    savedOf: (key) => saved.get(key),
    titleOf: () => "同名",
    timers,
  });

  drafts.set(noteKey(initialA), "a改");
  drafts.set(noteKey(initialB), "b改");
  store.touch(initialA);
  store.touch(initialB);
  await timers.advance(1500);

  assert.deepEqual(
    saves.map((item) => [item.target.path, item.target.baseMtime, item.body]),
    [
      ["a.md", 111, "a改"],
      ["b.md", 111, "b改"],
    ],
  );
  assert.equal(store.phaseOf(noteKey(initialA)), "saved");
  assert.equal(store.phaseOf(noteKey(initialB)), "saved");

  // 外部改名 a.md → c.md：应用层把编辑器/副本迁到新键后，autosave 只迁 a 的目标和状态。
  const renamedA = target("c.md", 222);
  drafts.delete(noteKey(initialA));
  drafts.set(noteKey(renamedA), "a改后");
  saved.delete(noteKey(initialA));
  saved.set(noteKey(renamedA), "a旧");
  store.rename(initialA, renamedA);
  assert.equal(store.phaseOf(noteKey(initialA)), "saved");
  assert.equal(store.phaseOf(noteKey(renamedA)), "dirty");
  assert.equal(store.phaseOf(noteKey(initialB)), "saved");

  store.touch(renamedA);
  await timers.advance(1500);
  assert.deepEqual(saves.at(-1), { target: renamedA, body: "a改后" });
  assert.equal(saves.length, 3);

  // 仅元数据变化（同路径新 mtime）：retarget 后下一次保存用新版本，不碰 b。
  const metaUpdated = target("b.md", 555);
  drafts.set(noteKey(initialB), "b再改");
  store.retarget(metaUpdated);
  store.touch(metaUpdated);
  await timers.advance(1500);
  assert.deepEqual(saves.at(-1), { target: metaUpdated, body: "b再改" });
  assert.equal(store.phaseOf(noteKey(renamedA)), "saved");
});

test("防抖待触发时改名保留剩余间隔与原目标节奏，到点只向新路径保存一次", async () => {
  const h = harness();
  const oldTarget: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };
  const nextTarget: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  h.drafts.set("n1", "新正文");
  h.store.touch(oldTarget);
  await h.timers.advance(500);

  h.store.rename(oldTarget, nextTarget);
  await h.timers.advance(999);
  assert.equal(h.calls.length, 0);

  await h.timers.advance(1);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.targets, [nextTarget]);
  assert.equal(h.store.phaseOf(noteKey(nextTarget)), "saved");
});

test("重试等待中改名迁移重试计数与剩余间隔，失败后按下一档继续重试新路径", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  const oldTarget: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };
  const nextTarget: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  h.drafts.set("n1", "新正文");
  h.store.touch(oldTarget);
  await h.timers.advance(1500);
  assert.equal(h.calls.length, 1);
  await h.timers.advance(500);

  h.store.rename(oldTarget, nextTarget);
  await h.timers.advance(999);
  assert.equal(h.calls.length, 1);
  await h.timers.advance(1);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.targets.at(-1), nextTarget);
  assert.equal(h.store.phaseOf(noteKey(nextTarget)), "dirty");

  await h.timers.advance(2999);
  assert.equal(h.calls.length, 2);
  await h.timers.advance(1);
  assert.equal(h.calls.length, 3);
  assert.deepEqual(h.targets.at(-1), nextTarget);
});

test("同路径换 ID 时 forget 让在途保存成功后不复活旧键基线与目标，也不再通知", async () => {
  const h = harness();
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(gate);
  const oldTarget: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };
  h.drafts.set("n1", "保留的旧草稿");
  h.store.saveNow(keyOf("n1"), oldTarget);
  await settle();
  assert.equal(h.calls.length, 1);

  let notified = 0;
  h.store.subscribe(() => {
    notified += 1;
  });
  h.store.forget(keyOf("n1"));
  const afterForget = notified;
  release({ ok: true, data: note("n1", "保留的旧草稿") });
  await settle();

  assert.equal(h.store.failure(), null);
  assert.equal(notified, afterForget);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");
  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 1);
});

test("同路径换 ID 时 forget 让在途保存失败后不记幽灵失败、不排重试也不再通知", async () => {
  const h = harness();
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(gate);
  const oldTarget: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };
  h.drafts.set("n1", "保留的旧草稿");
  h.store.saveNow(keyOf("n1"), oldTarget);
  await settle();
  assert.equal(h.calls.length, 1);

  let notified = 0;
  h.store.subscribe(() => {
    notified += 1;
  });
  h.store.forget(keyOf("n1"));
  const afterForget = notified;
  release({ ok: false, code: 2002, message: "旧保存失败" });
  await settle();

  assert.equal(h.store.failure(), null);
  assert.equal(notified, afterForget);
  assert.equal(h.store.phaseOf(keyOf("n1")), "dirty");
  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 1);
});

test("改名立即使旧键在途保存失效，迟到成功不写回旧键，仍脏时改向新路径重新保存", async () => {
  const h = harness();
  let release!: (outcome: Outcome<Note>) => void;
  const gate = new Promise<Outcome<Note>>((resolve) => {
    release = resolve;
  });
  h.respond(gate);
  const oldTarget: NoteTarget = { id: "n1", path: "n1.md", baseMtime: 111 };
  const nextTarget: NoteTarget = { id: "n1", path: "改名.md", baseMtime: 222 };
  h.drafts.set("n1", "新正文");
  h.store.saveNow(noteKey(oldTarget), oldTarget);
  await settle();
  assert.equal(h.calls.length, 1);

  h.store.rename(oldTarget, nextTarget);
  release({ ok: true, data: note("n1", "新正文") });
  await settle();
  assert.equal(h.store.phaseOf(noteKey(oldTarget)), "dirty");
  assert.equal(h.store.phaseOf(noteKey(nextTarget)), "dirty");

  h.respond({ ok: true, data: { ...note("n1", "新正文"), path: "改名.md" } });
  await h.timers.advance(1500);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.targets.at(-1), nextTarget);
  assert.equal(h.store.phaseOf(noteKey(nextTarget)), "saved");
});
