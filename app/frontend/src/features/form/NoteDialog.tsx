import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { Note, NoteTarget } from "../../shared/types.ts";
import { Button, Dialog, Field, InlineNotice, Select, TagInput } from "../../ui-kit/index.ts";
import type { FormStore } from "./store.ts";
import "./form.css";

/** 位置下拉的选项：value 为库根相对目录（"" 为根目录），label 为显示名。 */
export interface LocationChoice {
  value: string;
  label: string;
}

/** 未选位置时下拉框的占位值；库内相对路径不允许控制字符，不会与真实目录冲突。 */
const NO_LOCATION = "\u0000";

export interface NoteDialogClosed {
  mode: "create" | "edit";
  noteId: string;
  /** 编辑目标路径：同 id 多份时回焦到具体那一行，不按 id 猜。 */
  notePath: string;
  /** 打开弹窗那一刻的焦点元素；关闭后由根层决定回到它还是回退到所在行。 */
  trigger: HTMLElement | null;
}

export interface NoteDialogProps {
  store: FormStore;
  /** 封面相对路径换页面能加载的地址；由 app 传。 */
  coverUrl: (cover: string) => string;
  /** 整库已有标签候选；编辑标签时始终用全库，不随目录搜索或筛选缩窄。 */
  tagCandidates?: string[];
  /** 新建时位置下拉的已有文件夹与根目录；由根层从可信目录枚举组合。 */
  locations: readonly LocationChoice[];
  /** 新建成功后才调用：打开新页签并切过去；编辑成功不调用。 */
  onCreated?: (note: Note) => void;
  /** 编辑成功且路径可能变化时调用：根层按捕获的旧目标迁移页签、草稿与自动保存目标。 */
  onEdited?: (note: Note, previousTarget: NoteTarget) => void;
  /** 弹窗关闭（取消/Esc/保存/新建成功）后交回焦点归属信息；由根层编排回焦。 */
  onClosed?: (closed: NoteDialogClosed) => void;
}

/** 新建与编辑共用的标题/封面/标签弹窗；外观只管画，提交和失败文案来自 form/store.ts。 */
export function NoteDialog({
  store,
  coverUrl,
  tagCandidates = [],
  locations,
  onCreated,
  onEdited,
  onClosed,
}: NoteDialogProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  /** 加载失败的预览地址；地址换了就自动重新尝试。 */
  const [failedPreview, setFailedPreview] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const wasOpen = useRef(false);
  const opened = useRef<NoteDialogClosed>({
    mode: "create",
    noteId: "",
    notePath: "",
    trigger: null,
  });
  const creating = state.mode === "create";
  const locationOptions =
    state.dir !== null &&
    state.dir !== "" &&
    !locations.some((choice) => choice.value === state.dir)
      ? [{ value: state.dir, label: state.dir.split("/").join(" / ") }, ...locations]
      : locations;
  const preview =
    state.coverPreview ??
    (state.cover !== "" && state.coverData !== "" ? coverUrl(state.cover) : null);
  // 关掉再打开、或换了一个预览地址时重新试一次：外部把图补回来后不该一直藏着一块空框。
  useEffect(() => {
    setFailedPreview(null);
  }, [state.open, preview]);

  // 打开时记下触发元素，关闭时立即交回根层；不等待弹窗退场。
  useLayoutEffect(() => {
    if (state.open && !wasOpen.current) {
      const active = document.activeElement;
      opened.current = {
        mode: state.mode,
        noteId: state.target?.id ?? "",
        notePath: state.target?.path ?? "",
        trigger: active instanceof HTMLElement && active !== document.body ? active : null,
      };
    } else if (!state.open && wasOpen.current) {
      onClosed?.(opened.current);
    }
    wasOpen.current = state.open;
  }, [state.open, state.mode, state.target, onClosed]);

  const errorNotice = (animate: boolean) =>
    state.error === null ? null : (
      <InlineNotice tone="danger" animate={animate}>
        {state.error}
      </InlineNotice>
    );

  async function submit(): Promise<void> {
    const result = await store.submit();
    if (result === null) {
      return;
    }
    if (result.created) {
      onCreated?.(result.note);
    } else if (result.previousTarget !== null) {
      onEdited?.(result.note, result.previousTarget);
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
        {creating ? (
          <div className="form__group">
            <label className="field">
              <span className="field__label">位置</span>
              <Select
                value={state.dir ?? NO_LOCATION}
                aria-invalid={state.errorField === "location" ? true : undefined}
                disabled={state.pending}
                onChange={(event) => store.setDir(event.target.value)}
              >
                {state.dir === null ? (
                  <option value={NO_LOCATION} disabled>
                    选择位置
                  </option>
                ) : null}
                {locationOptions.map((choice) => (
                  <option key={choice.value} value={choice.value}>
                    {choice.label}
                  </option>
                ))}
              </Select>
            </label>
            {state.errorField === "location" ? errorNotice(true) : null}
          </div>
        ) : null}

        <div className="form__group">
          <Field
            label="标题"
            value={state.title}
            invalid={state.errorField === "title"}
            onChange={(event) => store.setTitle(event.target.value)}
            disabled={state.pending}
            autoComplete="off"
            spellCheck={false}
          />
          {state.errorField === "title" ? errorNotice(true) : null}
        </div>

        <div className="form__group">
          <span className="field__label">封面</span>
          <button
            type="button"
            className="form__cover"
            aria-label={preview === null ? "选封面" : "换一张封面"}
            disabled={state.pending}
            onClick={() => fileInput.current?.click()}
          >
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
          </button>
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
          {state.errorField === "cover" ? errorNotice(false) : null}
        </div>

        <div className="form__group">
          <TagInput
            label="标签"
            value={state.tags}
            draft={state.tagDraft}
            invalid={state.errorField === "tags"}
            onDraftChange={(text) => store.setTagDraft(text)}
            onAdd={() => store.addTag()}
            onRemove={(index) => store.removeTag(index)}
            suggestions={tagCandidates}
            disabled={state.pending}
          />
          {state.errorField === "tags" ? errorNotice(true) : null}
        </div>
        {state.errorField === null ? errorNotice(true) : null}
        <div className="form__actions">
          <Button
            variant="secondary"
            type="button"
            onClick={() => store.close()}
            disabled={state.pending}
          >
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={state.pending || (creating && state.dir === null)}
          >
            {state.pending ? (creating ? "新建中…" : "保存中…") : creating ? "新建" : "保存"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
