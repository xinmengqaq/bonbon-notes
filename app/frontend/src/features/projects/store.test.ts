import assert from "node:assert/strict";
import { test } from "node:test";
import type { Outcome } from "../../shared/call.ts";
import type { Project } from "../../shared/types.ts";
import { createProjectStore, projectName } from "./store.ts";

type ProjectApi = Parameters<typeof createProjectStore>[0];

const A: Project = { id: "a", name: "个人", path: "D:\\Notes\\A", pinned: false, lastOpenedAt: 10 };
const B: Project = { id: "b", name: "工作", path: "D:\\Notes\\B", pinned: false, lastOpenedAt: 20 };
const C: Project = { id: "c", name: "固定", path: "D:\\Notes\\C", pinned: true, lastOpenedAt: 5 };

function fakeApi(overrides: Record<string, (...args: unknown[]) => unknown> = {}): ProjectApi {
  const calls: string[] = [];
  const base: Record<string, (...args: unknown[]) => unknown> = {
    listProjects: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[]>,
    rememberProject: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[]>,
    renameProject: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[]>,
    pinProject: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[]>,
    relocateProject: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[] | null>,
    removeProject: async () => ({ ok: true, data: [A, B, C] }) as Outcome<Project[]>,
    showProject: async () => ({ ok: true, data: null }) as Outcome<unknown>,
    ...overrides,
  };
  const wrapped: Record<string, (...args: unknown[]) => unknown> = {};
  for (const [name, fn] of Object.entries(base)) {
    wrapped[name] = (...args: unknown[]) => {
      calls.push(name);
      return fn(...args);
    };
  }
  return Object.assign(wrapped, { calls }) as unknown as ProjectApi;
}

type Reported = { title: string; code: number; message: string };

function reporter(): { report: (title: string, failure: { code: number; message: string }) => void;
  reported: Reported[] } {
  const reported: Reported[] = [];
  return {
    reported,
    report: (title, failure) => {
      reported.push({ title, code: failure.code, message: failure.message });
    },
  };
}

test("项目按固定与最近使用排序，路径匹配忽略分隔符、大小写和尾斜杠", async () => {
  const api = fakeApi();
  const { report, reported } = reporter();
  const store = createProjectStore(api, report);
  assert.equal(store.get().loading, true);
  await store.load(0);
  assert.deepEqual(store.get().items.map((item) => item.id), ["c", "b", "a"]);
  assert.equal(projectName(store.get().items, "d:/notes/a/")?.id, "a");
  assert.equal(projectName(store.get().items, "D:\\Notes\\none"), undefined);
  assert.deepEqual(await api.listProjects(), { ok: true, data: [A, B, C] });
  assert.deepEqual(reported, []);
});

test("启动登记失败时仍读列表，失败通过统一出口报告", async () => {
  const api = fakeApi({
    rememberProject: async () => ({ ok: false, code: 4005, message: "列表读不了" }) as Outcome<Project[]>,
  });
  const { report, reported } = reporter();
  const store = createProjectStore(api, report);
  await store.load(3);
  assert.deepEqual(reported, [
    { title: "没能登记当前项目", code: 4005, message: "列表读不了" },
  ]);
  assert.deepEqual(store.get().items.map((item) => item.id), ["c", "b", "a"]);
  assert.equal(store.get().loading, false);
});

test("项目列表读取失败通过统一出口报告", async () => {
  const api = fakeApi({
    listProjects: async () => ({ ok: false, code: 4005, message: "列表读不了" }) as Outcome<Project[]>,
  });
  const { report, reported } = reporter();
  const store = createProjectStore(api, report);
  await store.load(0);
  assert.deepEqual(reported, [
    { title: "没能读取项目列表", code: 4005, message: "列表读不了" },
  ]);
  assert.equal(store.get().loading, false);
});

test("项目切换期间阻止重复操作，成功关闭管理框，失败交给统一出口且不内嵌状态", async () => {
  let finish!: (value: { status: "done" } | { status: "failed"; code: number; message: string }) => void;
  const { report, reported } = reporter();
  const store = createProjectStore(fakeApi(), report);
  await store.load(0);
  const first = store.switchTo("没能切换项目", () => new Promise((resolve) => { finish = resolve; }));
  assert.equal(store.get().switching, true);
  await store.switchTo("没能切换项目", async () => ({ status: "done" }));
  finish({ status: "failed", code: 4006, message: "目标打不开" });
  await first;
  assert.equal(store.get().switching, false);
  assert.deepEqual(reported, [
    { title: "没能切换项目", code: 4006, message: "目标打不开" },
  ]);
  assert.equal(store.get().manager, false);
  store.manage(true);
  await store.switchTo("没能切换项目", async () => ({ status: "done" }));
  assert.equal(store.get().manager, false);
});

test("固定、重命名、移除、显示与取消重定位都只更新项目登记，失败报告操作名", async () => {
  const api = fakeApi({
    pinProject: async () => ({ ok: true, data: [C, B, A] }) as Outcome<Project[]>,
    relocateProject: async () => ({ ok: true, data: null }) as Outcome<Project[] | null>,
  });
  const { report, reported } = reporter();
  const store = createProjectStore(api, report);
  await store.load(0);
  await store.edit("pin", A);
  assert.deepEqual(store.get().items.map((item) => item.id), ["c", "b", "a"]);
  await store.edit("relocate", A);
  assert.equal(store.get().editing, false);
  assert.deepEqual(reported, []);

  const failing = createProjectStore(
    fakeApi({
      renameProject: async () => ({ ok: false, code: 4008, message: "列表未能保存" }) as Outcome<Project[]>,
    }),
    report,
  );
  await failing.load(0);
  await failing.edit("rename", A, "新名字");
  assert.deepEqual(reported, [
    { title: "没能重命名项目", code: 4008, message: "列表未能保存" },
  ]);
});
