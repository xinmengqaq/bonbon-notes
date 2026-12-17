import assert from "node:assert/strict";
import { test } from "node:test";
import { TOAST_DURATION_MS, createToastStore } from "./toast.ts";

function fakeTimers() {
  let next = 0;
  const pending = new Map<number, { fn: () => void; ms: number }>();
  return {
    timers: {
      after(fn: () => void, ms: number): unknown {
        const id = (next += 1);
        pending.set(id, { fn, ms });
        return id;
      },
      cancel(handle: unknown): void {
        pending.delete(handle as number);
      },
    },
    count(): number {
      return pending.size;
    },
    fireNext(): number {
      const entry = pending.entries().next();
      if (entry.done) {
        return 0;
      }
      const [id, job] = entry.value;
      pending.delete(id);
      job.fn();
      return job.ms;
    },
  };
}

test("一次性提示立即显示，超时自动消失", () => {
  const fake = fakeTimers();
  const store = createToastStore({ timers: fake.timers });

  store.show("  上次没做完的操作已撤回。  ");

  assert.deepEqual(store.get(), { message: "上次没做完的操作已撤回。", tone: "default" });
  assert.equal(fake.count(), 1);
  assert.equal(fake.fireNext(), TOAST_DURATION_MS);
  assert.equal(store.get(), null);
});

test("多条不同提示按先后排队，同一时间只显示一条", () => {
  const fake = fakeTimers();
  const store = createToastStore({ durationMs: 1000, timers: fake.timers });

  store.show("一");
  store.show("二");
  store.show("三");

  assert.equal(store.get()?.message, "一");
  assert.equal(fake.count(), 1);

  assert.equal(fake.fireNext(), 1000);
  assert.equal(store.get()?.message, "二");

  assert.equal(fake.fireNext(), 1000);
  assert.equal(store.get()?.message, "三");

  assert.equal(fake.fireNext(), 1000);
  assert.equal(store.get(), null);
});

test("同文案在显示中或队列中合并，不叠加也不重复排队", () => {
  const fake = fakeTimers();
  const store = createToastStore({ durationMs: 1000, timers: fake.timers });

  store.show("A");
  store.show("A");
  assert.equal(store.get()?.message, "A");
  assert.equal(fake.count(), 1);

  store.show("B");
  store.show("B");
  fake.fireNext();
  assert.equal(store.get()?.message, "B");
  assert.equal(fake.count(), 1);

  fake.fireNext();
  assert.equal(store.get(), null);
});

test("显示中的同文案重置计时；危险文案保持危险色", () => {
  const fake = fakeTimers();
  const store = createToastStore({ durationMs: 1000, timers: fake.timers });

  store.show("没能删掉这一页：没法移进系统回收站，文件还在原处", { tone: "danger" });
  store.show("没能删掉这一页：没法移进系统回收站，文件还在原处");
  assert.equal(store.get()?.tone, "danger");
  assert.equal(fake.count(), 1);

  assert.equal(fake.fireNext(), 1000);
  assert.equal(store.get(), null);
});

test("空白提示不入队；dispose 清空队列与计时，之后的提示不再显示", () => {
  const fake = fakeTimers();
  const store = createToastStore({ timers: fake.timers });

  store.show("   ");
  assert.equal(store.get(), null);
  assert.equal(fake.count(), 0);

  store.show("一");
  store.show("二");
  store.dispose();
  assert.equal(store.get(), null);
  assert.equal(fake.count(), 0);

  store.show("三");
  assert.equal(store.get(), null);
});
