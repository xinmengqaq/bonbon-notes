import { useLayoutEffect, useEffect, useState } from "react";
import { loadEditor } from "../../features/editor/index.ts";
import type { CachedNote, NoteRef } from "../../shared/types.ts";
import { noteKey } from "../../shared/target.ts";
import type { createSession } from "../session.ts";
import { messageOf } from "../../shared/errors.ts";

type EditorModule = Awaited<ReturnType<typeof loadEditor>>;
type Session = ReturnType<typeof createSession>;

/** 只在活动页签上加载；正文与编辑器并行，缓存负责迟到的版本校验。 */
export function useNoteContent(session: Session, entry: CachedNote | undefined,
  prepare: (ref: NoteRef) => void, report: (message: string) => void, revision: number) {
  const [module, setModule] = useState<EditorModule>();
  const { api, editor, workspace, autosave } = session;
  useLayoutEffect(() => {
    if (!entry) return;
    let current = true;
    if (!module) void loadEditor().then(value => {
      if (current) setModule(value);
    }, () => { if (current) report(messageOf(undefined)); });
    if (entry.body === undefined) {
      void api.cache.ensure(entry).then(result => {
        if (!current) return;
        if (!result.ok) { report(result.message); return; }
        prepare(result.data);
      });
    } else {
      void api.cache.ensure(entry);
      if (!editor.hasDraft(entry)) prepare(entry);
    }
    return () => { current = false; };
  }, [api, entry, module, prepare, editor, report, revision]);
  useEffect(() => {
    const trim = () => api.cache.trim(note => {
      const active = workspace.get().active;
      return (active !== null && noteKey(active) === noteKey(note)) ||
        autosave.phaseOf(noteKey(note)) !== "saved";
    }, note => {
      autosave.forget(noteKey(note));
      editor.forget(note);
      session.image.forgetPath(note.path);
    });
    let scheduled = false;
    let disposed = false;
    const schedule = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        if (!disposed) trim();
        scheduled = false;
      });
    };
    const unsubscribe = api.cache.subscribe(schedule);
    const unsubscribeSave = autosave.subscribe(schedule);
    schedule();
    return () => { disposed = true; unsubscribe(); unsubscribeSave(); };
  }, [api, editor, workspace, autosave, session, entry?.path]);
  return module?.DocumentEditor;
}
