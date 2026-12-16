import type { AppliedChange, Events } from "./api/events.ts";
import type { AutosaveStore } from "./features/autosave/store.ts";
import type { EditorStore } from "./features/editor/store.ts";
import type { ImageStore } from "./features/image/store.ts";
import type { WorkspaceStore } from "./features/workspace/store.ts";

/** app.tsx 传给外部改动编排的几个模块；只取用得到的方法，测试可以传真 store。 */
export interface ExternalChangeDeps {
  events: Pick<Events, "start">;
  autosave: Pick<AutosaveStore, "phaseOf" | "acceptExternal" | "forget">;
  editor: Pick<EditorStore, "hasDraft" | "setBody" | "forget">;
  image: Pick<ImageStore, "toDisplay">;
  workspace: Pick<WorkspaceStore, "get" | "close">;
  leaveEditor(): void;
  prepareBody(id: string): void;
}

/**
 * 把 api/events.ts 已经更新进副本的外部改动带到编辑器、页签与自动保存。
 * 有未保存草稿的笔记（phase 不是 saved）不会让外部正文盖掉编辑器；
 * 外部只改了路径/元数据（draftKept）时也不碰草稿与自动保存基线。
 */
export function startExternalChanges(deps: ExternalChangeDeps): () => void {
  return deps.events.start({
    hasDraft: (id) => deps.autosave.phaseOf(id) !== "saved",
    onApplied: (change) => applyChange(change, deps),
  });
}

function applyChange(change: AppliedChange, deps: ExternalChangeDeps): void {
  if (change.kind === "removed") {
    deps.autosave.forget(change.id);
    deps.editor.forget(change.id);
    const wasActive = deps.workspace.get().activeId === change.id;
    deps.workspace.close(change.id);
    if (wasActive) {
      deps.leaveEditor();
      const next = deps.workspace.get().activeId;
      if (next !== null) {
        deps.prepareBody(next);
      }
    }
    return;
  }
  if (change.kind === "updated") {
    if (change.draftKept) {
      return;
    }
    const id = change.note.id;
    if (deps.workspace.get().tabs.includes(id) || deps.editor.hasDraft(id)) {
      deps.editor.setBody(id, deps.image.toDisplay(change.note.body));
    }
    deps.autosave.acceptExternal(id, change.note.body);
  }
}
