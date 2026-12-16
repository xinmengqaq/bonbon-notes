import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { Note } from "../../shared/types.ts";
import { createAutosaveStore } from "./store.ts";
import type { AutosaveDeps, Timers } from "./store.ts";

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
  timers: FakeTimers;
  respond: (outcome: Outcome<Note> | Promise<Outcome<Note>>) => void;
}

function harness(initial: Record<string, string> = { n1: "旧" }): Harness {
  const drafts = new Map<string, string | null>(Object.entries(initial));
  const reasons = new Map<string, string>();
  const saved = new Map<string, string>(Object.entries(initial));
  const calls: { id: string; body: string }[] = [];
  const timers = new FakeTimers();
  let responder: (id: string, body: string) => Outcome<Note> | Promise<Outcome<Note>> = (id, body) => ({
    ok: true,
    data: note(id, body),
  });

  const deps: AutosaveDeps = {
    save: async (id, body) => {
      calls.push({ id, body });
      return responder(id, body);
    },
    draftOf: (id) => (drafts.has(id) ? drafts.get(id)! : ""),
    blockedReasonOf: (id) => reasons.get(id) ?? null,
    savedOf: (id) => saved.get(id),
    titleOf: (id) => id,
    timers,
  };

  return {
    store: createAutosaveStore(deps),
    drafts,
    reasons,
    saved,
    calls,
    timers,
    respond(outcome) {
      responder = () => outcome;
    },
  };
}

test("停止输入 1.5 秒才发；期间再输入就重新计时，发的是最新正文", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.touch("n1");
  assert.equal(h.store.phaseOf("n1"), "dirty");

  await h.timers.advance(1499);
  assert.equal(h.calls.length, 0);

  await h.timers.advance(1);
  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
  assert.equal(h.store.phaseOf("n1"), "saved");
});

test("输入另一篇时两篇各存各的正文", async () => {
  const h = harness({ n1: "甲", n2: "乙" });
  h.drafts.set("n1", "甲改");
  h.drafts.set("n2", "乙改");
  h.store.touch("n1");
  h.store.touch("n2");

  await h.timers.advance(1500);

  assert.deepEqual(h.calls.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: "n1", body: "甲改" },
    { id: "n2", body: "乙改" },
  ]);
});

test("Ctrl+S 立刻发，不等 1.5 秒", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.saveNow("n1");
  await settle();

  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
  assert.equal(h.store.phaseOf("n1"), "saved");
});

test("改回原样不产生请求", async () => {
  const h = harness();
  h.drafts.set("n1", "新");
  h.store.touch("n1");
  h.drafts.set("n1", "旧");
  h.store.touch("n1");

  await h.timers.advance(1500);

  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "saved");
});

test("图片还在上传：正文为 null 时不发请求、不标失败，上传完再 touch", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.store.touch("n1");

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "dirty");
  assert.equal(h.store.failure(), null);

  h.drafts.set("n1", "新");
  h.store.touch("n1");
  await h.timers.advance(1500);
  assert.deepEqual(h.calls, [{ id: "n1", body: "新" }]);
});

test("图片上传失败：null 带原因，按保存失败重试三次后弹框", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.reasons.set("n1", "图片太大了，换一张小一点的");
  h.store.touch("n1");

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "dirty");

  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "failed");
  assert.deepEqual(h.store.failure(), {
    id: "n1",
    title: "n1",
    message: "图片太大了，换一张小一点的",
  });
});

test("flush 遇到没上传完的图片：回 false，不排重试，也不弹框", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.store.touch("n1");

  assert.equal(await h.store.flush(), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf("n1"), "dirty");
});

test("flush 遇到上传失败：标失败并回 false", async () => {
  const h = harness();
  h.drafts.set("n1", null);
  h.reasons.set("n1", "这张图片打不开，换一张试试");
  h.store.touch("n1");

  assert.equal(await h.store.flush(), false);
  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "failed");
  assert.equal(h.store.failure(), null);
});

test("失败按 1.5s / 3s / 6s 重试三次，之后弹确认框并停下", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch("n1");

  await h.timers.advance(1500);
  assert.equal(h.calls.length, 1);
  assert.equal(h.store.phaseOf("n1"), "dirty");

  await h.timers.advance(1499);
  assert.equal(h.calls.length, 1);
  await h.timers.advance(1);
  assert.equal(h.calls.length, 2);

  await h.timers.advance(3000);
  assert.equal(h.calls.length, 3);

  await h.timers.advance(6000);
  assert.equal(h.calls.length, 4);
  assert.equal(h.store.phaseOf("n1"), "failed");
  assert.deepEqual(h.store.failure(), { id: "n1", title: "n1", message: "写不进去" });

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
  h.store.touch("n1");
  await h.timers.advance(1500);
  assert.equal(h.store.phaseOf("n1"), "saving");

  h.drafts.set("n1", "第二次");
  h.store.touch("n1");
  release({ ok: true, data: note("n1", "第一次") });
  await settle();

  assert.equal(h.store.phaseOf("n1"), "dirty");
  await h.timers.advance(1500);
  assert.deepEqual(h.calls.map((call) => call.body), ["第一次", "第二次"]);
  assert.equal(h.store.phaseOf("n1"), "saved");
});

test("确认框重试：立刻再存，成功就清掉失败状态", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch("n1");
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.notEqual(h.store.failure(), null);

  h.respond({ ok: true, data: note("n1", "新") });
  h.store.retry();
  await settle();

  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf("n1"), "saved");
});

test("确认框取消：对话框收起，未保存标记还在，不自动重试", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch("n1");
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);

  h.store.dismiss();
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf("n1"), "failed");

  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 4);
});

test("flush：把脏的立刻写完，全部成功才回 true", async () => {
  const h = harness({ n1: "甲", n2: "乙" });
  h.drafts.set("n1", "甲改");
  h.drafts.set("n2", "乙改");
  h.store.touch("n1");
  h.store.touch("n2");

  const ok = await h.store.flush();

  assert.equal(ok, true);
  assert.equal(h.calls.length, 2);
  assert.equal(h.store.phaseOf("n1"), "saved");
  assert.equal(h.store.phaseOf("n2"), "saved");
});

test("flush 失败：回 false，不弹框、不排重试", async () => {
  const h = harness();
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新");
  h.store.touch("n1");

  const ok = await h.store.flush();

  assert.equal(ok, false);
  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf("n1"), "failed");

  await h.timers.advance(60_000);
  assert.equal(h.calls.length, 1);
});

test("没改过的一篇是已保存，不会排请求", async () => {
  const h = harness();
  h.store.touch("n1");
  await h.timers.advance(1500);

  assert.equal(h.calls.length, 0);
  assert.equal(h.store.phaseOf("n1"), "saved");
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
    save: async (id, body) => {
      calls.push(body);
      count += 1;
      return count === 1 ? first : { ok: true, data: note(id, body) };
    },
    draftOf: (id) => drafts.get(id) ?? "",
    savedOf: (id) => saved.get(id),
    titleOf: (id) => id,
    timers,
  });

  drafts.set("n1", "第一次");
  store.touch("n1");
  await timers.advance(1500);
  drafts.set("n1", "第二次");

  const flushed = store.flush();
  release({ ok: true, data: note("n1", "第一次") });

  assert.equal(await flushed, true);
  assert.deepEqual(calls, ["第一次", "第二次"]);
  assert.equal(store.phaseOf("n1"), "saved");
});

test("forget：清掉还没到点的定时器与失败框，删掉的篇不再发保存", async () => {
  const h = harness({ n1: "旧", n2: "旧" });
  h.respond({ ok: false, code: 2002, message: "写不进去" });
  h.drafts.set("n1", "新1");
  h.store.touch("n1");
  await h.timers.advance(1500);
  await h.timers.advance(1500);
  await h.timers.advance(3000);
  await h.timers.advance(6000);
  assert.deepEqual(h.store.failure(), { id: "n1", title: "n1", message: "写不进去" });

  h.respond({ ok: true, data: note("n2", "新2") });
  h.drafts.set("n2", "新2");
  h.store.touch("n2");

  // 删除后编辑器与副本里都没有这两篇；forget 把失败框和 n2 的定时器一起撤掉。
  h.drafts.delete("n1");
  h.saved.delete("n1");
  h.drafts.delete("n2");
  h.saved.delete("n2");
  h.store.forget("n1");
  h.store.forget("n2");

  assert.equal(h.store.failure(), null);
  assert.equal(h.store.phaseOf("n1"), "saved");
  assert.equal(h.store.phaseOf("n2"), "saved");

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
  h.store.touch("n1");
  assert.equal(h.store.phaseOf("n1"), "dirty");

  // app 在外部改动无草稿冲突时同时更新了编辑器和自动保存基线。
  h.drafts.set("n1", "外部新");
  h.store.acceptExternal("n1", "外部新");

  assert.equal(h.store.phaseOf("n1"), "saved");
  await h.timers.advance(2000);
  assert.equal(h.calls.length, 0);
});
