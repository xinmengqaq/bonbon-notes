import { useSyncExternalStore } from "react";
import { Button, Dialog, Field, InlineNotice, Select } from "../../ui-kit/index.ts";
import type { FolderDialogStore } from "./folderDialog.ts";
import { folderChoices, folderPathLabel } from "./tree.ts";
import "./library.css";

export interface NewFolderDialogProps {
  store: FolderDialogStore;
  /** 可信目录枚举的文件夹；与根目录一起组成位置下拉选项。 */
  folders: readonly string[];
  /** 创建成功并关闭后回传真实目录路径；根层据此重取目录列表并展开到新目录。 */
  onCreated?: (path: string) => void;
}

/** 位置未定时下拉框的占位值；库内相对路径不允许控制字符，不会与真实目录冲突。 */
const NO_LOCATION = "\u0000";

/** 新建文件夹：显示并允许调整将创建到的位置；失败保留输入并按字段提示。 */
export function NewFolderDialog({ store, folders, onCreated }: NewFolderDialogProps) {
  const state = useSyncExternalStore(store.subscribe, store.get, store.get);
  const choices = folderChoices(folders);
  const parent = state.parent;
  const options =
    parent !== null && !choices.some((choice) => choice.value === parent)
      ? [{ value: parent, label: folderPathLabel(parent) }, ...choices]
      : choices;

  const errorNotice = (animate: boolean) =>
    state.error === null ? null : (
      <InlineNotice tone="danger" animate={animate}>
        {state.error}
      </InlineNotice>
    );

  async function submit(): Promise<void> {
    const path = await store.submit();
    if (path !== null) {
      onCreated?.(path);
    }
  }

  return (
    <Dialog
      open={state.open}
      title="新建文件夹"
      onOpenChange={(open) => {
        if (!open) {
          store.close();
        }
      }}
    >
      <form
        className="folder-dialog"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="folder-dialog__group">
          <label className="field">
            <span className="field__label">位置</span>
            <Select
              value={parent ?? NO_LOCATION}
              aria-invalid={state.errorField === "location" ? true : undefined}
              disabled={state.pending}
              onChange={(event) => store.setParent(event.target.value)}
            >
              {parent === null ? (
                <option value={NO_LOCATION} disabled>
                  选择位置
                </option>
              ) : null}
              {options.map((choice) => (
                <option key={choice.value} value={choice.value}>
                  {choice.label}
                </option>
              ))}
            </Select>
          </label>
          {state.errorField === "location" ? errorNotice(true) : null}
        </div>

        <div className="folder-dialog__group">
          <Field
            label="名称"
            value={state.name}
            invalid={state.errorField === "name"}
            onChange={(event) => store.setName(event.target.value)}
            disabled={state.pending}
            autoComplete="off"
            spellCheck={false}
          />
          {state.errorField === "name" ? errorNotice(true) : null}
        </div>

        {state.errorField === null ? errorNotice(true) : null}
        <div className="folder-dialog__actions">
          <Button
            variant="secondary"
            type="button"
            onClick={() => store.close()}
            disabled={state.pending}
          >
            取消
          </Button>
          <Button variant="primary" type="submit" disabled={state.pending || parent === null}>
            {state.pending ? "新建中…" : "新建"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
