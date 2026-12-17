import { useSyncExternalStore } from "react";
import { Icon, IconButton } from "../../ui-kit/index.ts";
import { saveButtonState } from "./saveButton.ts";
import type { AutosaveStore } from "./store.ts";
import "./autosave.css";

/** 页签栏右侧的手动保存：调用 autosave.saveNow，不改变自动保存策略与 Ctrl+S。 */
export function SaveButton({ store, noteId }: { store: AutosaveStore; noteId: string | null }) {
  const phase = useSyncExternalStore(
    store.subscribe,
    () => (noteId === null ? null : store.phaseOf(noteId)),
    () => (noteId === null ? null : store.phaseOf(noteId)),
  );
  const state = saveButtonState(phase);

  return (
    <IconButton
      className="save-btn"
      label={state.label}
      tooltip={state.hint}
      disabled={state.disabled}
      onClick={() => {
        if (noteId !== null) {
          store.saveNow(noteId);
        }
      }}
    >
      <Icon name="save" size={15} strokeWidth={1.9} />
    </IconButton>
  );
}
