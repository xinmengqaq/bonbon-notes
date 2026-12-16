import { useSyncExternalStore } from "react";
import { DocumentEditor } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Note } from "../../shared/types.ts";
import type { EditorStore } from "./store.ts";
import { countChars, formatStamp } from "./store.ts";
import "./editor.css";

export interface EditorPaneProps {
  /** 正在编辑的正文，归 editor/store.ts。 */
  store: EditorStore;
  /** 当前页签对应的那篇笔记；切页签时只换这篇。 */
  note: Note;
  /** 正文变了：先写进 editor，再交给 app 通知 autosave。 */
  onEdit: (id: string, body: string) => void;
  /** 编辑器里的 Ctrl+S / Cmd+S；发不发请求由 autosave 决定。 */
  onSaveShortcut: () => void;
  /** 刚插入、还在上传的插图；原样交给 md-blockkit 做重新裁剪。 */
  imageDrafts: ReadonlyMap<string, ImageDraft>;
  /** 新草稿一到就交给 image 模块立刻落盘；这里不认上传协议。 */
  onImageDraftCreate: (draft: ImageDraft) => void;
  /** 草稿不再需要时释放预览地址；这里只转交，不碰对象 URL。 */
  onImageDraftRelease: (previewUrl: string) => void;
}

/** 纸面与正文。整页只有一个 DocumentEditor 实例，切页签只换 value。 */
export function EditorPane({
  store,
  note,
  onEdit,
  onSaveShortcut,
  imageDrafts,
  onImageDraftCreate,
  onImageDraftRelease,
}: EditorPaneProps) {
  const body = useSyncExternalStore(
    store.subscribe,
    () => store.bodyOf(note.id),
    () => store.bodyOf(note.id),
  );
  const stamp = formatStamp(note.updated);

  return (
    <div className="editor">
      <article className="paper" id="editor-panel" role="tabpanel" aria-label={note.title}>
        <i className="paper__tape" aria-hidden="true" />
        <header className="paper__head">
          <p className="paper__meta">
            {stamp.day === "" ? null : <span className="paper__date">{stamp.day}</span>}
            {stamp.time === "" ? null : <span>{stamp.time}</span>}
            {note.tags.map((tag, index) => (
              <span className="paper__tag" key={`${tag}-${index}`}>
                # {tag}
              </span>
            ))}
          </p>
        </header>

        <div className="paper__editor">
          <DocumentEditor
            className="paper__block-editor"
            value={body}
            onChange={(next) => onEdit(note.id, next)}
            placeholder="写点什么…"
            onSaveShortcut={onSaveShortcut}
            imageDrafts={imageDrafts}
            onImageDraftCreate={onImageDraftCreate}
            onImageDraftRelease={onImageDraftRelease}
          />
        </div>
      </article>
    </div>
  );
}

/** 页签右侧的字数；正文每变一次跟着重算，不让整个工作区跟着重画。 */
export function WordCount({ store, noteId }: { store: EditorStore; noteId: string }) {
  const body = useSyncExternalStore(
    store.subscribe,
    () => store.bodyOf(noteId),
    () => store.bodyOf(noteId),
  );

  return (
    <span className="editor__words" title="字数">
      {countChars(body)}
      <i>字</i>
    </span>
  );
}
