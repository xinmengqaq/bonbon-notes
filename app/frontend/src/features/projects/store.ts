import type { Api } from "../../api/index.ts";
import { messageOf } from "../../shared/errors.ts";
import type { Project } from "../../shared/types.ts";

export type WorkspaceActionResult =
  | { status: "done" }
  | { status: "cancelled" }
  | { status: "failed"; code: number; message: string };

export type ReportFailure = (
  title: string,
  failure: { code: number; message: string },
) => void;

type ProjectApi = Pick<Api, "rememberProject" | "listProjects" | "renameProject" | "pinProject" |
  "relocateProject" | "removeProject" | "showProject">;
type Prompt = { kind: "close" } | { kind: "remove" | "rename"; project: Project };
type Edit = "pin" | "remove" | "rename" | "relocate" | "show";
interface State {
  items: Project[];
  loading: boolean;
  switching: boolean;
  editing: boolean;
  manager: boolean;
  prompt: Prompt | null;
}

const LIST_TITLE = "没能读取项目列表";
const REMEMBER_TITLE = "没能登记当前项目";

function sorted(items: Project[]) {
  return [...items].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.lastOpenedAt - a.lastOpenedAt);
}

function pathKey(path: string): string {
  const normalized = path.replaceAll("/", "\\").toLowerCase();
  return normalized.length > 3 ? normalized.replace(/\\+$/, "") : normalized;
}

export function projectName(items: Project[], root: string | null) {
  if (root === null) return undefined;
  const path = pathKey(root);
  return items.find((item) => pathKey(item.path) === path);
}

function editTitle(kind: Edit, project: Project): string {
  switch (kind) {
    case "pin":
      return project.pinned ? "没能取消固定项目" : "没能固定项目";
    case "show":
      return "没能在文件夹中显示";
    case "rename":
      return "没能重命名项目";
    case "remove":
      return "没能从列表移除项目";
    case "relocate":
      return "没能重新选择项目位置";
  }
}

export function createProjectStore(api: ProjectApi, reportFailure: ReportFailure) {
  let state: State = {
    items: [], loading: true, switching: false, editing: false, manager: false, prompt: null,
  };
  const listeners = new Set<() => void>();
  function patch(values: Partial<State>) {
    state = { ...state, ...values };
    listeners.forEach((listener) => listener());
  }
  let revision = 0;
  async function load(gen: number) {
    const token = ++revision;
    patch({ loading: true });
    try {
      const result = await (gen ? api.rememberProject(gen) : api.listProjects());
      if (token !== revision) return;
      if (result.ok) {
        patch({ items: sorted(result.data) });
        return;
      }
      if (!gen) {
        reportFailure(LIST_TITLE, result);
        return;
      }
      // 登记失败不能改变已启用的库；只读列表仍可能可用。
      reportFailure(REMEMBER_TITLE, result);
      try {
        const fallback = await api.listProjects();
        if (token !== revision) return;
        if (fallback.ok) patch({ items: sorted(fallback.data) });
        else reportFailure(LIST_TITLE, fallback);
      } catch {
        if (token === revision) {
          reportFailure(LIST_TITLE, { code: 0, message: messageOf(undefined) });
        }
      }
    } catch {
      if (token === revision) {
        reportFailure(gen ? REMEMBER_TITLE : LIST_TITLE, {
          code: 0,
          message: messageOf(undefined),
        });
      }
    } finally {
      if (token === revision) patch({ loading: false });
    }
  }

  function busy() {
    return state.loading || state.editing || state.switching;
  }

  async function switchTo(title: string, action: () => Promise<WorkspaceActionResult>) {
    if (busy()) return;
    patch({ switching: true, prompt: null });
    try {
      const result = await action();
      if (result.status === "done") patch({ manager: false });
      if (result.status === "failed") reportFailure(title, result);
    } catch {
      reportFailure(title, { code: 0, message: messageOf(undefined) });
    } finally {
      patch({ switching: false });
    }
  }

  async function edit(kind: Edit, project: Project, name = "") {
    if (busy()) return;
    patch({ editing: true, prompt: null });
    try {
      if (kind === "show") {
        const result = await api.showProject(project);
        if (!result.ok) reportFailure(editTitle(kind, project), result);
        return;
      }
      const actions = {
        pin: () => api.pinProject(project),
        rename: () => api.renameProject(project, name.trim()),
        remove: () => api.removeProject(project),
        relocate: () => api.relocateProject(project),
      };
      const result = await actions[kind]();
      if (!result.ok) reportFailure(editTitle(kind, project), result);
      else if (result.data) patch({ items: sorted(result.data) });
    } catch {
      reportFailure(editTitle(kind, project), { code: 0, message: messageOf(undefined) });
    } finally {
      patch({ editing: false });
    }
  }

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load, switchTo, edit, busy,
    manage(manager: boolean) {
      if (!state.switching && !state.editing) patch({ manager, prompt: null });
    },
    prompt(prompt: Prompt | null) {
      if (!busy()) patch({ prompt });
    },
  };
}

export type ProjectStore = ReturnType<typeof createProjectStore>;
