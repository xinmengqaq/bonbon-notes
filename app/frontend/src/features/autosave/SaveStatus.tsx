import { useSyncExternalStore } from "react";
import type { SavePhase } from "../../shared/types.ts";
import type { AutosaveStore } from "./store.ts";
import "./autosave.css";

const LABEL: Record<SavePhase, string> = {
  saved: "已保存",
  dirty: "未保存",
  saving: "保存中",
  failed: "保存失败",
};

/** 页签栏右侧的保存状态点：颜色和提示由 autosave 的 phase 决定。 */
export function SaveStatus({ store, noteId }: { store: AutosaveStore; noteId: string }) {
  const phase = useSyncExternalStore(
    store.subscribe,
    () => store.phaseOf(noteId),
    () => store.phaseOf(noteId),
  );
  const label = LABEL[phase];

  return (
    <span className={`save-state save-state--${phase}`} role="img" aria-label={label} title={label}>
      <i />
    </span>
  );
}
