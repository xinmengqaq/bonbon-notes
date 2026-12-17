import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import { DocumentEditor } from "md-blockkit";
import type { ImageDraft } from "md-blockkit";
import type { Note } from "../../shared/types.ts";
import {
  WORD_COUNT_MERGE_MS,
  Icon,
  IconButton,
  animateWordCountDown,
  animateWordCountUp,
  cancelMotion,
} from "../../ui-kit/index.ts";
import type { EditorStore, WordCountSample } from "./store.ts";
import { countChars, formatStamp, wordCountDirection } from "./store.ts";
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
  const mode = useSyncExternalStore(store.subscribe, store.mode, store.mode);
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
            mode={mode}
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
export function WordCount({ store, noteId }: { store: EditorStore; noteId: string }) {
  const body = useSyncExternalStore(
    store.subscribe,
    () => store.bodyOf(noteId),
    () => store.bodyOf(noteId),
  );
  const count = countChars(body);
  const countRef = useRef<HTMLSpanElement | null>(null);
  const shown = useRef<WordCountSample | null>(null);
  const target = useRef<WordCountSample>({ noteId, count });
  const timer = useRef<number | null>(null);

  useLayoutEffect(() => {
    target.current = { noteId, count };
    const node = countRef.current;
    const last = shown.current;
    if (last === null || last.noteId !== noteId) {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
      shown.current = { noteId, count };
      if (node !== null) {
        cancelMotion(node);
      }
      return;
    }
    if (last.count === count) {
      return;
    }
    const play = () => {
      timer.current = null;
      const from = shown.current;
      const to = target.current;
      if (from === null || from.noteId !== to.noteId) {
        return;
      }
      shown.current = { noteId: to.noteId, count: to.count };
      const direction = wordCountDirection(from, to);
      const element = countRef.current;
      if (element === null || direction === "none") {
        return;
      }
      if (direction === "up") {
        animateWordCountUp(element);
      } else {
        animateWordCountDown(element);
      }
    };
    if (timer.current === null) {
      timer.current = window.setTimeout(play, WORD_COUNT_MERGE_MS);
    }
  }, [noteId, count]);

  useEffect(
    () => () => {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
      }
    },
    [],
  );

  return (
    <span className="editor__words" title="字数" aria-label={`${count} 字`}>
      <span className="editor__words-count" ref={countRef} aria-hidden="true">
        {count}
      </span>
      <i aria-hidden="true">字</i>
    </span>
  );
}
