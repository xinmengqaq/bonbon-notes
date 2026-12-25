import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties } from "react";
import type { DocumentEditor as EditorComponent } from "md-blockkit/editor";
import type { DocumentEditorHandle, ImageDraft } from "md-blockkit";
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
import { countBlocks, formatStamp, wordCountDirection } from "./store.ts";
import { EditorWidthHandle } from "./EditorWidthHandle.tsx";
import type { createViewport } from "./viewport.ts";
import "./editor.css";

export interface EditorPaneProps {
  DocumentEditor: typeof EditorComponent;
  viewport: ReturnType<typeof createViewport>;
  blossom: boolean;
  /** 纸面宽度偏好；拖动右缘握柄调整，全局用户级。 */
  editorWidth: number;
  onEditorWidthChange: (width: number) => void;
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
  /** 外部图片刷新遇到阅读模式的失败占位符时，临时借用编辑渲染露出重试按钮；不改用户模式。 */
  retryEdit?: boolean;
}

/** 纸面与正文。整页只有一个 DocumentEditor 实例，切页签只换 value。 */
export function EditorPane({
  DocumentEditor,
  viewport,
  blossom,
  editorWidth,
  onEditorWidthChange,
  store,
  note,
  onEdit,
  onSaveShortcut,
  imageDrafts,
  onImageDraftCreate,
  onImageDraftRelease,
  retryEdit = false,
}: EditorPaneProps) {
  const ref: NoteRef = { path: note.path };
  const body = useSyncExternalStore(
    store.subscribe,
    () => store.bodyOf(ref),
    () => store.bodyOf(ref),
  );
  const mode = useSyncExternalStore(store.subscribe, store.mode, store.mode);
  const scrollArea = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLElement>(null);
  const editorRef = useRef<DocumentEditorHandle>(null);
  const key = noteKey(ref);
  useLayoutEffect(() => viewport.attach(scrollArea.current!, key), [viewport, key]);
  const syncWordCount = useCallback(() => {
    const snapshot = editorRef.current?.getDocumentSnapshot();
    if (snapshot === undefined) {
      return;
    }
    store.setWordCount({ noteId: key, count: countBlocks(snapshot.blocks) });
  }, [store, key]);
  const pendingWordCountSync = useRef<{ frame: number; timer: number } | null>(null);
  const cancelWordCountSync = useCallback(() => {
    const pending = pendingWordCountSync.current;
    if (pending === null) {
      return;
    }
    if (pending.frame !== 0) {
      window.cancelAnimationFrame(pending.frame);
    }
    if (pending.timer !== 0) {
      window.clearTimeout(pending.timer);
    }
    pendingWordCountSync.current = null;
  }, []);
  /*
   * 编辑器聚焦时外部 value 先挂起，失焦的动画帧里才真正应用；onEditorEvent 的外部 document 事件早于应用。
   * 切篇和外部替换因此延后一帧读取，并在任务末尾再读一次快照，避免把上一篇字数写到新篇名下。
   */
  const scheduleWordCountSync = useCallback(() => {
    cancelWordCountSync();
    const pending = { frame: 0, timer: 0 };
    pendingWordCountSync.current = pending;
    pending.frame = window.requestAnimationFrame(() => {
      syncWordCount();
      pending.timer = window.setTimeout(() => {
        if (pendingWordCountSync.current === pending) {
          pendingWordCountSync.current = null;
        }
        syncWordCount();
      }, 0);
    });
  }, [cancelWordCountSync, syncWordCount]);
  const wordCountReady = useRef(false);
  // 首次挂载直接写入首个样本；之后切篇和外部正文替换等编辑器应用 value 后再同步。
  useLayoutEffect(() => {
    if (!wordCountReady.current) {
      wordCountReady.current = true;
      syncWordCount();
      return cancelWordCountSync;
    }
    scheduleWordCountSync();
    return cancelWordCountSync;
  }, [body, key, syncWordCount, scheduleWordCountSync, cancelWordCountSync]);
  const stamp = formatStamp(note.mtime);

  return (
    <div
      className="editor"
      ref={scrollArea}
      style={{ "--paper-width": `${editorWidth}px` } as CSSProperties}
    >
      <div className="paper__width-rail">
        <EditorWidthHandle
          width={editorWidth}
          onCommit={onEditorWidthChange}
          paperRef={paperRef}
          containerRef={scrollArea}
        />
      </div>
      <article
        className="paper"
        id="editor-panel"
        role="tabpanel"
        aria-label={note.title}
        ref={paperRef}
      >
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
            ref={editorRef}
            className="paper__block-editor"
            value={body}
            onChange={(next) => onEdit(targetOfNote(note), next)}
            onEditorEvent={(event) => {
              if (event.type === "input" || (event.type === "document" && event.source !== "external")) {
                scheduleWordCountSync();
                return;
              }
              if (event.type === "blur" || (event.type === "document" && event.source === "external")) {
                scheduleWordCountSync();
              }
            }}
            placeholder="写点什么…"
            mode={retryEdit ? "edit" : mode}
            colorSwatches={blossom ? blossomSwatches : undefined}
            minHeight={420}
            showSlashMenu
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
 * 页签右侧的字数；EditorPane 用编辑器公开快照块树更新样本，这里只订阅显示，不让整个工作区跟着重画。
 * 同一篇里增加/减少时给数字一个方向不同的轻量动效；首次载入与切篇不播，
 * 连续输入按 WORD_COUNT_MERGE_MS 合并，只动 transform/opacity 不挤布局。
 */
export function WordCount({ store }: { store: EditorStore }) {
  const [sample, setSample] = useState<WordCountSample | null>(() => store.wordCount());
  // 布局阶段订阅：EditorPane 也在 layout effect 写入首个样本，避免首帧先显示 0。
  useLayoutEffect(() => {
    const sync = () => setSample(store.wordCount());
    sync();
    return store.subscribe(sync);
  }, [store]);
  const noteId = sample?.noteId ?? "";
  const count = sample?.count ?? 0;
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
