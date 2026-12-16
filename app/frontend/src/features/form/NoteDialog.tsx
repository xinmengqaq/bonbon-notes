import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Note } from "../../shared/types.ts";
import { Button, Dialog, Field, TagInput } from "../../ui-kit/index.ts";
import type { FormStore } from "./store.ts";
import "./form.css";

export interface NoteDialogProps {
  store: FormStore;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  /** 整库已有标签候选；编辑标签时始终用全库，不随目录搜索或筛选缩窄。 */
  tagCandidates?: string[];
  /** 新建成功后才调用：打开新页签并切过去；编辑成功不调用。 */
  onCreated?: (note: Note) => void;
}

/** 新建与编辑共用的标题/封面/标签弹窗；外观只管画，提交和失败文案来自 form/store.ts。 */
export function NoteDialog({ store, coverUrl, tagCandidates = [], onCreated }: NoteDialogProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  /** 加载失败的预览地址；地址换了就自动重新尝试。 */
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const creating = state.mode === "create";
  const preview =
    state.coverPreview ??
    (state.cover !== "" && state.coverData !== "" ? coverUrl(state.cover) : null);
  // 关掉再打开、或换了一个预览地址时重新试一次：外部把图补回来后不该一直藏着一块空框。
  useEffect(() => {
    setFailedPreview(null);
  }, [state.open, preview]);
  const error =
    state.error === null ? null : (
      <p className="form__error" role="alert">
        {state.error}
      </p>
    );

  async function submit(): Promise<void> {
    const result = await store.submit();
    if (result !== null && result.created) {
      onCreated?.(result.note);
    }
  }

  return (
    <Dialog
      open={state.open}
      title={creating ? "新建笔记" : "编辑笔记"}
      onOpenChange={(open) => {
        if (!open) {
          store.close();
        }
      }}
    >
      <form
        className="form"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="form__group">
          <Field
            label="标题"
            value={state.title}
            onChange={(event) => store.setTitle(event.target.value)}
            disabled={state.pending}
            autoComplete="off"
            spellCheck={false}
          />
          {state.errorField === "title" ? error : null}
        </div>

        <div className="form__group">
          <span className="field__label">封面</span>
          <div className="form__cover">
            {preview === null ? null : (
              <img
                className="form__cover-img"
                src={preview}
                alt=""
                draggable={false}
                data-broken={failedPreview === preview ? "true" : undefined}
                onError={() => setFailedPreview(preview)}
                onLoad={() => setFailedPreview(null)}
              />
            )}
          </div>
          <div className="form__cover-actions">
            <Button
              variant="secondary"
              type="button"
              disabled={state.pending}
              onClick={() => fileInput.current?.click()}
            >
              {preview === null ? "选封面" : "换一张"}
            </Button>
            {preview === null ? null : (
              <Button
                variant="ghost"
                type="button"
                disabled={state.pending}
                onClick={() => store.clearCover()}
              >
                去掉
              </Button>
            )}
          </div>
          <input
            ref={fileInput}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file !== undefined) {
                void store.setCover(file);
              }
            }}
          />
          {state.errorField === "cover" ? error : null}
        </div>

        <div className="form__group">
          <TagInput
            label="标签"
            value={state.tags}
            draft={state.tagDraft}
            onDraftChange={(text) => store.setTagDraft(text)}
            onAdd={() => store.addTag()}
            onRemove={(index) => store.removeTag(index)}
            suggestions={tagCandidates}
            disabled={state.pending}
          />
          {state.errorField === "tags" ? error : null}
        </div>
        {state.errorField === null ? error : null}
        <div className="form__actions">
          <Button variant="secondary" type="button" onClick={() => store.close()} disabled={state.pending}>
            取消
          </Button>
          <Button variant="primary" type="submit" disabled={state.pending}>
            {state.pending ? (creating ? "新建中…" : "保存中…") : creating ? "新建" : "保存"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
