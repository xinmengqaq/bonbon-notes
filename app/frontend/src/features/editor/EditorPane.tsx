import { useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { DocumentEditor } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import { noteKey, targetOfNote } from "../../shared/target.ts";
import type { Note, NoteRef, NoteTarget } from "../../shared/types.ts";
import {
  blossomSwatches,
  WORD_COUNT_MERGE_MS,
  Icon,
  IconButton,
  animateWordCount,
} from "../../ui-kit/index.ts";
import type { EditorStore, WordCountSample } from "./store.ts";
import { countChars, formatStamp, wordCountDirection } from "./store.ts";
import type { createViewport } from "./viewport.ts";
import "./editor.css";

export interface EditorPaneProps {
  viewport: ReturnType<typeof createViewport>;
  blossom: boolean;
  /** 正在编辑的正文，归 editor/store.ts。 */
  store: EditorStore;
  /** 当前页签对应的那篇笔记；切页签时只换这篇。 */
  note: Note;
  /** 正文变了：带上当前目标快照，先写进 editor，再交给 app 通知 autosave。 */
  onEdit: (target: NoteTarget, body: string) => void;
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
  viewport,
  blossom,
  store,
  note,
  onEdit,
  onSaveShortcut,
  imageDrafts,
  onImageDraftCreate,
  onImageDraftRelease,
}: EditorPaneProps) {
  const ref: NoteRef = { id: note.id, path: note.path };
  const body = useSyncExternalStore(
    store.subscribe,
    () => store.bodyOf(ref),
    () => store.bodyOf(ref),
  );
  const mode = useSyncExternalStore(store.subscribe, store.mode, store.mode);
  const scrollArea = useRef<HTMLDivElement>(null);
  const key = noteKey(ref);
  useLayoutEffect(() => viewport.attach(scrollArea.current!, key), [viewport, key]);
  const stamp = formatStamp(note.updated);

  return (
    <div className="editor" ref={scrollArea}>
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
            onChange={(next) => onEdit(targetOfNote(note), next)}
            placeholder="写点什么…"
            mode={mode}
            colorSwatches={blossom ? blossomSwatches : undefined}
            minHeight={420}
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

/** 页签栏右上角的阅读模式开关；按钮归宿主，编辑器不显示自己的切换按钮。 */
export function ReadingToggle({ store }: { store: EditorStore }) {
  const mode = useSyncExternalStore(store.subscribe, store.mode, store.mode);
  const reading = mode === "read";
  const label = reading ? "退出阅读模式" : "进入阅读模式";

  return (
    <IconButton
      className="reading-toggle"
      label={label}
      tooltip={label}
      aria-pressed={reading}
      onClick={() => store.setMode(reading ? "edit" : "read")}
    >
      <Icon name={reading ? "edit" : "read"} size={16} />
    </IconButton>
  );
}

/**
 * 页签右侧的字数；正文每变一次跟着重算，不让整个工作区跟着重画。
 * 同一篇里增加/减少时给数字一个方向不同的轻量动效；首次载入与切篇不播，
 * 连续输入按 WORD_COUNT_MERGE_MS 合并，只动 transform/opacity 不挤布局。
 */
export function WordCount({ store, note }: { store: EditorStore; note: NoteRef | null }) {
  const noteId = note === null ? "" : noteKey(note);
  const body = useSyncExternalStore(
    store.subscribe,
    () => (note === null ? "" : store.bodyOf(note)),
    () => (note === null ? "" : store.bodyOf(note)),
  );
  const count = countChars(body);
  const stroke = useRef<HTMLSpanElement>(null);
  const shown = useRef<WordCountSample | null>(null);

  useLayoutEffect(() => {
    const next = { noteId, count };
    const direction = wordCountDirection(shown.current, next);
    const line = stroke.current;
    if (!line || direction === "none") {
      shown.current = next;
      return;
    }
    let animation: Animation | undefined;
    const timer = window.setTimeout(() => {
      shown.current = next;
      animation = animateWordCount(line, direction);
    }, WORD_COUNT_MERGE_MS);
    return () => {
      window.clearTimeout(timer);
      animation?.cancel();
    };
  }, [noteId, count]);

  return (
    <span className="editor__words" title="字数" aria-label={`${count} 字`}>
      <span className="editor__words-count" aria-hidden="true">
        {count}
        <span className="editor__words-stroke" ref={stroke} />
      </span>
      <i aria-hidden="true">字</i>
    </span>
  );
}
